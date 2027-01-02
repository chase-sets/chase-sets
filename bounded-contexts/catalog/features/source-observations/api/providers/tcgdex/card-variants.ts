import {
  tcgplayerSharedProductKey,
  type TcgplayerSharedPrinting,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { SourceObservationExternalCatalogItemReference } from "../../../domain/domain";
import {
  dropRepeatedCatalogItemReferencesAcrossVariants,
  extractCatalogProviderExternalReferences,
} from "../../promotion/provider-external-reference-extractor";
import type { CatalogProviderIntegrationProfile, CatalogProviderVariantRule } from "../profile-types";
import { baseSetLastPrint, isFirstEditionStamp, soldPrintings, specialCopyFinishes } from "./card-corrections";

type JsonRecord = Readonly<Record<string, unknown>>;

export type PokemonCardVariant = Readonly<{
  key: string;
  displayName: string;
  sourceKey: string | null;
  isPrimaryImage: boolean;
  parallelSet: boolean;
}>;

type TcgdexCardVariants = Readonly<{
  /** Which kinds the card was printed in. Shadowless and the Poke Ball foils are not among them. */
  variants?: Readonly<Record<string, boolean>>;
  /** Every version of the card, stamped and jumbo ones too, each with its own marketplace products. */
  variants_detailed?: readonly JsonRecord[];
  pricing?: JsonRecord;
}>;

/**
 * How ordinary a version of a card is, best first. A version printed for an event, with an error or
 * oversized has its own marketplace product, which must not stand for the ordinary card.
 */
const versionRank = { ordinary: 0, otherFoil: 1, stampedOrMisprinted: 2, oversized: 3 } as const;
type CardVersion = Readonly<{ variantKey: string; rank: number; sourceKey: string; detail: JsonRecord }>;

/** Versions TCGdex names only in the detailed list, by the words it uses there. */
const detailedOnlySubtypes: ReadonlySet<string> = new Set(["shadowless", "shadowless-red-cheek", baseSetLastPrint]);
const detailedOnlyReverseFoils: ReadonlySet<string> = new Set([
  "pokeball",
  "masterball",
  "duskball",
  "friendball",
  "loveball",
  "quickball",
  "team-rocket",
]);
/**
 * What a whole set's reverse foils can look like. A card with such a one and no plain one has it as its
 * reverse foil, under that variant's key, so an Item made before the look had a name stays the same Item.
 * Beside a plain one it is a variant of its own.
 */
const reverseFoilLooks: ReadonlySet<string> = new Set(["energy", "firework", "set-logo"]);
const unnamedReverseFoil = "parallel-set";
/** Before the name of a print that did not come in a booster pack, in the profile's source keys. */
const specialPrintPrefix = "special:";
/** Also TCGdex's mark for the 1st Edition, which it leaves out for most Japanese sets that have one. */
const firstEditionSourceKey = "firstEdition";
/** The subtypes a first print carries. The red-cheeked Pikachu is a card of its own beside it. */
const firstEditionSubtypes: ReadonlySet<string> = new Set(["", "unlimited", "shadowless"]);

function isOrdinaryReverseFoil(detail: JsonRecord): boolean {
  return (
    text(detail.type) === "reverse" &&
    !text(detail.subtype) &&
    ["", "standard"].includes(text(detail.size)) &&
    [detail.stamp ?? []].flat().map(text).filter(Boolean).length === 0
  );
}

function hasPlainReverseFoil(card: TcgdexCardVariants): boolean {
  return (card.variants_detailed ?? []).some((detail) => isOrdinaryReverseFoil(detail) && !text(detail.foil));
}

/**
 * The source key whose label a card's reverse foil gets, or null for an ordinary one. Ball patterns are
 * variants of their own. A foil without a name here is called a parallel set and nothing more.
 */
function reverseFoilLook(profile: CatalogProviderIntegrationProfile, card: TcgdexCardVariants): string | null {
  const names = (foil: string) => variantRuleBySourceKey(profile, foil) !== null;
  if (!names(unnamedReverseFoil)) return null;
  const foils = (card.variants_detailed ?? [])
    .filter(isOrdinaryReverseFoil)
    .map((detail) => text(detail.foil))
    .filter((foil) => !detailedOnlyReverseFoils.has(foil) || !names(foil));
  if (foils.length === 0 || foils.includes("")) return null;
  const [look, ...others] = new Set(foils.filter((foil) => reverseFoilLooks.has(foil) && names(foil)));
  return look && others.length === 0 ? look : unnamedReverseFoil;
}

/** The source key of a print that did not come in a booster pack, or null when the profile has no name for it. */
function specialPrintSourceKey(profile: CatalogProviderIntegrationProfile, detail: JsonRecord): string | null {
  const name = text(detail.specialPrint);
  const sourceKey = `${specialPrintPrefix}${name}`;
  const { variantRules } = profile.normalizedObservationMapping;
  return name && variantRules.some((rule) => rule.sourceKeys.includes(sourceKey)) ? sourceKey : null;
}

/**
 * The version whose foil a card's only holo has. Then it is the card's holo, under that variant's key, so an Item
 * made before the foil had a name stays the same Item. Beside a plain holo it is a variant of its own.
 *
 * TCGplayer sells it as a product of its own, so a product recorded for the whole card is not about it.
 */
function onlyHolo(profile: CatalogProviderIntegrationProfile, card: TcgdexCardVariants): JsonRecord | null {
  const isHolo = (type: string) => normalizeVariantKey(profile, type) === normalizeVariantKey(profile, "holo");
  if (!Object.entries(card.variants ?? {}).some(([key, value]) => value === true && isHolo(key))) return null;
  const holos = (card.variants_detailed ?? []).filter(
    (detail) =>
      isHolo(text(detail.type)) &&
      ["", "unlimited"].includes(text(detail.subtype)) &&
      ["", "standard"].includes(text(detail.size)) &&
      [detail.stamp ?? []].flat().map(text).filter(Boolean).length === 0,
  );
  const [only, ...others] = holos;
  return only && others.length === 0 && specialPrintSourceKey(profile, only) ? only : null;
}

function cardVersion(
  profile: CatalogProviderIntegrationProfile,
  detail: JsonRecord,
  hasPlainReverse: boolean,
  isOnlyHolo: boolean,
): CardVersion | null {
  const type = text(detail.type);
  if (!type) return null;
  const subtype = text(detail.subtype);
  const foil = text(detail.foil);
  const stamps = [detail.stamp ?? []].flat().map(text).filter(Boolean);
  const oversized = !["", "standard"].includes(text(detail.size));
  const version = (sourceKey: string, rank: number): CardVersion => ({
    variantKey: normalizeVariantKey(profile, sourceKey),
    rank: oversized ? versionRank.oversized : rank,
    sourceKey,
    detail,
  });

  const special = isOnlyHolo ? null : specialPrintSourceKey(profile, detail);
  if (special) return version(special, versionRank.ordinary);
  if (stamps.length === 1 && isFirstEditionStamp(stamps[0])) {
    const plain = firstEditionSubtypes.has(subtype) && !foil;
    return version(firstEditionSourceKey, plain ? versionRank.ordinary : versionRank.stampedOrMisprinted);
  }
  // A stored profile version can be older than a name. It goes on without that print, and its reverse foil stays
  // the card's ordinary one.
  const isPrint = subtype !== baseSetLastPrint || variantRuleBySourceKey(profile, subtype) !== null;
  if (stamps.length === 0 && detailedOnlySubtypes.has(subtype) && isPrint) {
    return version(subtype, versionRank.ordinary);
  }
  const isNamed = stamps.length === 0 && !subtype && type === "reverse" && variantRuleBySourceKey(profile, foil);
  if (isNamed && detailedOnlyReverseFoils.has(foil)) return version(foil, versionRank.ordinary);
  if (isNamed && reverseFoilLooks.has(foil)) return version(hasPlainReverse ? foil : type, versionRank.ordinary);
  if (stamps.length > 0 || !["", "unlimited"].includes(subtype)) return version(type, versionRank.stampedOrMisprinted);
  return version(type, foil ? versionRank.otherFoil : versionRank.ordinary);
}

function cardVersions(profile: CatalogProviderIntegrationProfile, card: TcgdexCardVariants): readonly CardVersion[] {
  const hasPlainReverse = hasPlainReverseFoil(card);
  const holo = onlyHolo(profile, card);
  return (card.variants_detailed ?? []).flatMap(
    (detail) => cardVersion(profile, detail, hasPlainReverse, detail === holo) ?? [],
  );
}

/** Whether a variant is known from the detailed list alone, so nothing recorded for the whole card is about it. */
function detailedOnly(sourceKey: string | null): boolean {
  return (
    sourceKey !== null &&
    (detailedOnlySubtypes.has(sourceKey) ||
      detailedOnlyReverseFoils.has(sourceKey) ||
      reverseFoilLooks.has(sourceKey) ||
      sourceKey.startsWith(specialPrintPrefix))
  );
}

/** Whether a version in the detailed list makes its variant exist without a mark for it. */
function isVariantByDetail(sourceKey: string): boolean {
  return sourceKey === firstEditionSourceKey || detailedOnly(sourceKey);
}

/**
 * Whether the card's mark for a reverse foil stands for its ball patterns alone. TCGdex marks a card
 * that has one either way, and lists each reverse foil it was printed in. A pattern without a variant
 * of its own still counts as the plain reverse foil, and so does one TCGplayer sells.
 */
function hasOnlyBallReverseFoils(card: TcgdexCardVariants, versions: readonly CardVersion[]): boolean {
  const reverseFoils = versions.filter(
    ({ detail, rank }) => text(detail.type) === "reverse" && rank !== versionRank.oversized,
  );
  return (
    reverseFoils.length > 0 &&
    reverseFoils.every((version) => detailedOnlyReverseFoils.has(version.sourceKey)) &&
    !soldPrintings(card.pricing)?.reverse
  );
}

/**
 * The variants a card was printed in, each its own Catalog Item, in the profile's order. The primary
 * one keeps the card's own source key; a variant only the detailed list names never takes it. That can
 * be the 1st Edition too: a card that details an ordinary print with the stamp was printed in it,
 * whatever its mark says.
 *
 * A finish printed only as a special copy is no variant, nor is a plain reverse foil when the card has
 * only ball patterns. If it would have been the primary one, no other variant takes its place: the
 * card's own key may already name an Item of that finish, and giving the key to another variant would
 * move that Item to it.
 */
export function tcgdexCardVariants(
  profile: CatalogProviderIntegrationProfile,
  card: TcgdexCardVariants,
): readonly PokemonCardVariant[] {
  const marked = distinctSourceKeys(
    profile,
    Object.entries(card.variants ?? {})
      .filter(([key, value]) => value === true && key.trim().length > 0)
      .map(([key]) => key.trim()),
  );
  const versions = cardVersions(profile, card);
  const detailed = distinctSourceKeys(
    profile,
    versions
      .filter(({ rank, sourceKey }) => rank === versionRank.ordinary && isVariantByDetail(sourceKey))
      .map((version) => version.sourceKey),
  ).filter((key) => !marked.some((other) => normalizeVariantKey(profile, other) === normalizeVariantKey(profile, key)));
  const reverseKey = normalizeVariantKey(profile, "reverse");
  const looks = new Map<string, string | null>([[reverseKey, reverseFoilLook(profile, card)]]);
  const holo = onlyHolo(profile, card);
  if (holo) looks.set(normalizeVariantKey(profile, "holo"), specialPrintSourceKey(profile, holo));
  const variant = (sourceKey: string, isPrimaryImage: boolean): PokemonCardVariant => {
    const key = normalizeVariantKey(profile, sourceKey);
    return {
      key,
      displayName: variantLabel(profile, looks.get(key) ?? sourceKey),
      sourceKey,
      isPrimaryImage,
      parallelSet: variantRuleByVariantKey(profile, key)?.parallelSet ?? false,
    };
  };

  const primaryKey = marked.find((key) => normalizeVariantKey(profile, key) === "standard") ?? marked[0] ?? null;
  if (primaryKey === null) {
    return namedByEdition([
      {
        key: "standard",
        displayName: "Standard Set",
        sourceKey: null,
        isPrimaryImage: true,
        parallelSet: false,
      },
      ...detailed.map((key) => variant(key, false)),
    ]);
  }
  const variantKeyOf = (sourceKey: string) => normalizeVariantKey(profile, sourceKey);
  const notPrinted = new Set(specialCopyFinishes(card, variantKeyOf));
  if (hasOnlyBallReverseFoils(card, versions)) notPrinted.add(variantKeyOf("reverse"));
  return namedByEdition(
    [...marked.filter((key) => !notPrinted.has(variantKeyOf(key))), ...detailed]
      .sort(compareVariantSourceKeys(profile))
      .map((key) => variant(key, key === primaryKey)),
  );
}

/** The variants that are an edition, which collectors tell the ordinary print of the same card apart from. */
const editionVariantKeys: ReadonlySet<string> = new Set([
  "1st-edition",
  "shadowless",
  "shadowless-red-cheeks",
  "1999-2000-print",
]);

/** What the ordinary print of such a card is called, without and with foil. */
export const tcgdexUnlimitedPrintLabels = ["Unlimited", "Unlimited Foil"] as const;

/** What an Item of that print is called that was made before, or null for any other variant. */
export function formerPokemonCardVariantLabel(label: string | null | undefined): string | null {
  const [unlimited, unlimitedFoil] = tcgdexUnlimitedPrintLabels;
  if (label === unlimited) return "Standard Set";
  return label === unlimitedFoil ? "Standard Set Foil" : null;
}

/**
 * Names the ordinary print of a card that has another edition by its own, `Unlimited`. It still says the foil,
 * which tells a seller's SKU of the same product apart. The variant's key stays, so an Item made before keeps to it.
 */
function namedByEdition(variants: readonly PokemonCardVariant[]): readonly PokemonCardVariant[] {
  if (!variants.some((variant) => editionVariantKeys.has(variant.key))) return variants;
  const [unlimited, unlimitedFoil] = tcgdexUnlimitedPrintLabels;
  return variants.map((variant) => {
    if (variant.displayName === "Standard Set") return { ...variant, displayName: unlimited };
    if (variant.displayName !== "Standard Set Foil") return variant;
    return { ...variant, displayName: unlimitedFoil };
  });
}

/** The TCGplayer printing each variant is sold as when it shares another variant's product. */
const sharedPrintings: Readonly<Record<string, TcgplayerSharedPrinting>> = {
  holofoil: "foil",
  "1st-edition": "1st-edition",
  "error-red-cheeks-1st-edition": "1st-edition",
  "reverse-holo": "reverse-holofoil",
};

/**
 * The marketplace products of each variant, at most one per marketplace. They come from the most
 * ordinary version TCGdex details for the variant, and only without one from what it records for the
 * whole card. A version with several products names none of them.
 *
 * TCGplayer sells both editions of a card, and often its reverse holofoil, under one product, and
 * tells them apart by the SKU's printing. The first variant keeps the plain product key and the others
 * have the printing's shared key. Any other repeated product is about no variant in particular.
 */
export function tcgdexCardReferencesByVariant(input: {
  profile: CatalogProviderIntegrationProfile;
  card: TcgdexCardVariants;
  cardVariants: readonly PokemonCardVariant[];
  languageCode: string;
}): ReadonlyMap<string, readonly SourceObservationExternalCatalogItemReference[]> {
  const { profile, card } = input;
  const rules = profile.externalReferenceExtractionRules.rules.filter(
    (rule) => rule.target === "catalog-item-reference",
  );
  const versions = cardVersions(profile, card);
  const specialHoloKey = onlyHolo(profile, card) ? normalizeVariantKey(profile, "holo") : null;
  const referencesByVariant = new Map<string, readonly SourceObservationExternalCatalogItemReference[]>();
  const ordinaryProducts = new Set<string>();
  const product = (reference: SourceObservationExternalCatalogItemReference) =>
    `${reference.providerKey}:${reference.externalKey}`;

  for (const variant of input.cardVariants) {
    const scope = variantRuleByVariantKey(profile, variant.key) ?? {
      variantKey: variant.key,
      sourceKeys: variant.sourceKey ? [variant.sourceKey] : [],
      pricingKeys: [variant.key],
    };
    const read = (payload: object) =>
      extractCatalogProviderExternalReferences({
        rules,
        payload: payload as JsonObject,
        variant: scope,
        languageCode: input.languageCode,
      }).externalCatalogItemReferences;
    const own = versions.filter((version) => version.variantKey === variant.key);
    const rank = Math.min(...own.map((version) => version.rank));
    const fromVersions =
      rank === versionRank.oversized
        ? []
        : own.filter((version) => version.rank === rank).flatMap((version) => read(version.detail));
    const isOwnPrint = detailedOnly(variant.sourceKey) || variant.key === specialHoloKey;
    const fromCard = rank === versionRank.oversized || isOwnPrint ? [] : read(card);

    const references = [...new Set(rules.map((rule) => rule.providerKey))].flatMap((providerKey) => {
      const named = fromVersions.filter((reference) => reference.providerKey === providerKey);
      const used = named.length > 0 ? named : fromCard.filter((reference) => reference.providerKey === providerKey);
      const [externalKey, ...others] = new Set(used.map((reference) => reference.externalKey));
      return externalKey && others.length === 0 ? [{ providerKey, externalKey }] : [];
    });
    referencesByVariant.set(variant.key, references);
    if (!variant.key.startsWith("error-") && variant.key !== "shadowless-red-cheeks") {
      for (const reference of references) ordinaryProducts.add(product(reference));
    }
  }

  // A SKU's printing cannot distinguish an error from its corrected copy. Existing prints keep their
  // products. Only TCGplayer can split the Red Cheeks product by edition.
  const redCheeks = referencesByVariant.get("shadowless-red-cheeks") ?? [];
  const sharedProducts = new Set<string>();
  for (const variant of input.cardVariants) {
    const references = (referencesByVariant.get(variant.key) ?? []).filter((reference) => {
      if (!variant.key.startsWith("error-") && variant.key !== "shadowless-red-cheeks") return true;
      if (ordinaryProducts.has(product(reference))) return false;
      return (
        variant.key !== "error-red-cheeks-1st-edition" ||
        reference.providerKey === "tcgplayer" ||
        !redCheeks.some((other) => product(other) === product(reference))
      );
    });
    referencesByVariant.set(
      variant.key,
      references.map((reference) => {
        if (reference.providerKey !== "tcgplayer") return reference;
        if (!sharedProducts.has(reference.externalKey)) {
          sharedProducts.add(reference.externalKey);
          return reference;
        }
        const printing = sharedPrintings[variant.key];
        const productId = reference.externalKey.slice("product:".length);
        return printing ? { ...reference, externalKey: tcgplayerSharedProductKey(productId, printing) } : reference;
      }),
    );
  }

  return dropRepeatedCatalogItemReferencesAcrossVariants(referencesByVariant);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** One source key per variant, in the profile's order. */
function distinctSourceKeys(
  profile: CatalogProviderIntegrationProfile,
  sourceKeys: readonly string[],
): readonly string[] {
  const byVariantKey = new Map<string, string>();
  for (const sourceKey of [...sourceKeys].sort(compareVariantSourceKeys(profile))) {
    const variantKey = normalizeVariantKey(profile, sourceKey);
    if (!byVariantKey.has(variantKey)) byVariantKey.set(variantKey, sourceKey);
  }
  return [...byVariantKey.values()];
}

function compareVariantSourceKeys(profile: CatalogProviderIntegrationProfile) {
  const order = (sourceKey: string) => variantRuleBySourceKey(profile, sourceKey)?.sortOrder ?? 100;
  return (left: string, right: string): number => order(left) - order(right) || left.localeCompare(right);
}

function normalizeVariantKey(profile: CatalogProviderIntegrationProfile, sourceKey: string): string {
  return (
    variantRuleBySourceKey(profile, sourceKey)?.variantKey ??
    sourceKey
      .trim()
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
  );
}

function variantLabel(profile: CatalogProviderIntegrationProfile, sourceKey: string): string {
  return (
    variantRuleBySourceKey(profile, sourceKey)?.displayName ??
    `${profile.normalizedObservationMapping.unknownVariantLabelPrefix} - ${humanizeVariantKey(sourceKey)}`
  );
}

function compact(sourceKey: string): string {
  return sourceKey.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function variantRuleBySourceKey(
  profile: CatalogProviderIntegrationProfile,
  sourceKey: string,
): CatalogProviderVariantRule | null {
  const wanted = compact(sourceKey);
  return (
    profile.normalizedObservationMapping.variantRules.find((rule) =>
      rule.sourceKeys.some((key) => compact(key) === wanted),
    ) ?? null
  );
}

function variantRuleByVariantKey(
  profile: CatalogProviderIntegrationProfile,
  variantKey: string,
): CatalogProviderVariantRule | null {
  return profile.normalizedObservationMapping.variantRules.find((rule) => rule.variantKey === variantKey) ?? null;
}

function humanizeVariantKey(sourceKey: string): string {
  return sourceKey
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}
