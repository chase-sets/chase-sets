import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import {
  ebayCertificate,
  ebayCondition,
  identifyingCertificate,
  type EbayCondition,
} from "../../ebay-connection/domain/condition";
import type { Scan } from "../../ebay-connection/domain/listing-matches";
import { stopsLocation, type SetupProblem } from "../../ebay-connection/domain/setup-problems";
import type { SetupSelection } from "../../ebay-connection/domain/setup-selection";
import { ebaySku } from "../../ebay-connection/domain/sku";
import { composeChannelListingPublication } from "../../listing-composition/domain/compose";
import type {
  ChannelListingCompositionInput,
  ChannelPublicationBlockingReason,
  ChannelPublicationSettings,
} from "../../listing-composition/domain/contracts";
import type { ChannelPublicationPrice } from "../../publication-port/domain/contracts";
import { stateCondition } from "../../publication-port/domain/stated-condition";
import { ebayCompositionProfiles } from "./profile";

/** Everything eBay needs for a listing it does not have yet, apart from its photos. */
export type NewEbayListing = Readonly<{
  sku: string;
  title: string;
  description: string;
  aspects: Readonly<Record<string, readonly string[]>>;
  condition: EbayCondition;
  certificate: string | null;
  categoryId: string;
  quantity: number;
  price: ChannelPublicationPrice;
  merchantLocationKey: string;
  policies: Readonly<{ fulfillment: string; payment: string; return: string }>;
}>;

export type NewListingFacts = Readonly<{
  listing: Extract<ChannelListingCompositionInput["listing"], { kind: "present" }>;
  inventoryItemId: string;
  storageLocationId: string | null;
  /** The eBay products Catalog knows for this exact card. */
  products: readonly string[];
  /** The game name attached to each category, when Channels has applied the Category fact. */
  ebayGameCategories?: readonly Readonly<{ categoryId: string; gameName: string | null }>[];
}>;

/** A graded card the seller's last check saw for sale on eBay. */
export type ListedSlab = Readonly<{ certificate: string; title: string | null }>;

export type NewListingScope = Readonly<{
  connection: ChannelListingCompositionInput["connection"];
  settings: ChannelPublicationSettings;
  setup: SetupSelection;
  /** What the last check of the setup found wrong with it. */
  setupProblems: readonly SetupProblem[];
  scan: Pick<Scan, "heldItems" | "heldProducts" | "assigned">;
  listed: readonly ListedSlab[];
}>;

/** What stops a listing and the seller can change. */
export const newListingProblems = [
  "matches",
  "location",
  "setup",
  "price",
  "condition",
  "photos",
  "sealed",
  "game",
  "settings",
] as const;
export type NewListingProblem = (typeof newListingProblems)[number];

export type NewListingJudgement =
  | Readonly<{ kind: "ready"; listing: NewEbayListing }>
  | Readonly<{ kind: "problem"; problem: NewListingProblem; listed?: ListedSlab }>
  /** Sold out, not for sale, or already on eBay: nothing to say about it here. */
  | Readonly<{ kind: "unavailable" }>;

/** eBay's category for a single trading card, raw or graded. */
const singleCards = "183454";
/** eBay refuses a fixed price below this. */
export const minimumPriceMinor = 99;
const maximumTitle = 80;
const maximumAspect = 65;
const maximumCertificate = 30;

/** eBay's name for the best condition of an ungraded card. */
const bestUngraded = "Near mint or better";

const { categories, dimensions } = catalogSeedIds;
/** Games by the categories Catalog files their single cards under, with eBay's name for each. */
const legacyGames: readonly (readonly [categoryIds: readonly string[], name: string])[] = [
  [[categories.singles, categories.pokemonTcg], "Pok\u00e9mon TCG"],
  [[categories.magicCardPrints, categories.magicTheGathering], "Magic: The Gathering"],
  [[categories.yugiohCardPrints, categories.yugioh], "Yu-Gi-Oh! TCG"],
  [[categories.onePieceCardPrints, categories.onePieceCardGame], "One Piece CCG"],
  [[categories.lorcanaCardPrints, categories.lorcana], "Disney Lorcana"],
];

const sellerSettings: readonly ChannelPublicationBlockingReason[] = [
  "listing-excluded",
  "category-not-allowed",
  "low-stock-withheld",
];
const prices: readonly ChannelPublicationBlockingReason[] = ["missing-price", "price-out-of-range", "invalid-currency"];

/** A seller's own photo of a card, and the side it shows when they said so. */
export type OwnPhoto = Readonly<{ url: string; side: PhotoSide | null }>;
export type PhotoSide = "front" | "back";

/** The sides a damaged card still needs a photo of. Any other card may be listed with any photo of it. */
export function missingPhotos(facts: NewListingFacts, photos: readonly OwnPhoto[]): readonly PhotoSide[] {
  const { gradedCard, selectedOptions } = facts.listing.identity;
  const { dimensionId, optionIds } = dimensions.condition;
  const damaged = selectedOptions.some(
    (option) => option.dimensionId === dimensionId && option.optionId === optionIds.damaged,
  );
  if (!damaged || gradedCard.kind === "present") return [];
  return (["front", "back"] as const).filter((side) => !photos.some((photo) => photo.side === side));
}

export function judgeNewEbayListing(scope: NewListingScope, facts: NewListingFacts): NewListingJudgement {
  const problem = (reason: NewListingProblem) => ({ kind: "problem", problem: reason }) as const;
  const { identity } = facts.listing;
  const link = scope.scan.assigned.find((assigned) => assigned.inventoryItemId === facts.inventoryItemId);
  if (link?.managed && link.connectionId === scope.connection.connectionId) return { kind: "unavailable" };

  const profile = ebayCompositionProfiles.find(
    ({ identity: { environment } }) => environment === scope.connection.environment,
  )!;
  // Prices, quantities and the seller's own rules are the ones every later update follows.
  const composed = composeChannelListingPublication({
    connection: scope.connection,
    listing: facts.listing,
    providerProductReference: { kind: "unlinked" },
    providerCatalogItemReference: { kind: "unlinked" },
    settings: { kind: "configured", settings: scope.settings },
    link: { kind: "none" },
    profile: { kind: "registered", profile },
    mappings: [],
  });
  if (composed.kind === "blocked") {
    const { reasons } = composed;
    if (reasons.every((reason) => sellerSettings.includes(reason))) return problem("settings");
    if (reasons.every((reason) => sellerSettings.includes(reason) || prices.includes(reason))) return problem("price");
    return { kind: "unavailable" };
  }
  if (composed.intent === "delist" || identity.itemTitle.kind === "absent") return { kind: "unavailable" };
  const { price, quantity } = composed.draft;

  const graded = identity.gradedCard.kind === "present" ? identity.gradedCard.snapshot : null;
  const certificate = identifyingCertificate(ebayCertificate(graded?.certificationNumber));
  // A certificate names one physical card, so stock added since the check is found by it too.
  const listed = scope.listed.find((slab) => slab.certificate === certificate);
  if (
    link ||
    listed ||
    scope.scan.heldItems.includes(facts.inventoryItemId) ||
    facts.products.some((product) => scope.scan.heldProducts.includes(product))
  )
    return { ...problem("matches"), ...(listed ? { listed } : {}) };

  if (!graded && !identity.selectedOptions.length) return problem("sealed");
  const game = resolveGame(identity.categoryIds, facts.ebayGameCategories);
  if (!game) return problem("game");
  const condition = ebayCondition(identity.selectedOptions, graded !== null);
  if (!condition) return problem("condition");
  if (price.amountMinor < minimumPriceMinor) return problem("price");
  const location = scope.setup.locationPairs.find((pair) => pair.storageLocationId === facts.storageLocationId);
  if (!location) return problem("location");
  if (stopsLocation(scope.setupProblems, location.merchantLocationKey)) return problem("setup");

  const name = identity.itemTitle.value;
  const subtitle = identity.itemSubtitle.kind === "present" ? identity.itemSubtitle.value : "";
  const stated = graded ? null : stateCondition(identity.selectedOptions, bestUngraded);
  const label = graded ? `${graded.gradingCompany} ${graded.grade} ` : stated ? `${stated.title} ` : "";
  const summary = identity.productSummary.kind === "present" ? identity.productSummary.value : "";
  // Catalog names a card by its name and then its number, as in "Dragonite 4/62".
  const [, cardName, cardNumber] = /^(.+)\s(\S*\d\S*)$/u.exec(name) ?? [null, name, null];
  const policy = (type: SetupSelection["policies"][number]["policyType"]) =>
    scope.setup.policies.find(({ policyType }) => policyType === type)!.policyId;
  return {
    kind: "ready",
    listing: {
      sku: ebaySku(facts.inventoryItemId),
      // Cut apart from its label, so a long first word still leaves a part of the name.
      title: label + shorten([name, subtitle], maximumTitle - label.length),
      description: [...new Set([name, subtitle, summary, stated?.description ?? ""])]
        .filter(Boolean)
        .map((line) => `<p>${escapeHtml(line)}</p>`)
        .join(""),
      aspects: {
        Game: [game],
        "Card Name": [shorten([cardName!], maximumAspect)],
        ...(cardNumber ? { "Card Number": [shorten([cardNumber], maximumAspect)] } : {}),
      },
      condition,
      certificate: certificate && certificate.length <= maximumCertificate ? certificate : null,
      categoryId: singleCards,
      quantity,
      price,
      merchantLocationKey: location.merchantLocationKey,
      policies: { fulfillment: policy("fulfillment"), payment: policy("payment"), return: policy("return") },
    },
  };
}

function resolveGame(
  categoryIds: readonly string[],
  categoryFacts: readonly Readonly<{ categoryId: string; gameName: string | null }>[] | undefined,
): string | null {
  const names = new Set<string>();
  if (categoryFacts) {
    const byId = new Map(categoryFacts.map((fact) => [fact.categoryId, fact.gameName]));
    for (const categoryId of categoryIds) {
      const name = byId.get(categoryId);
      if (name) {
        names.add(name.trim());
      } else {
        for (const [legacyIds, legacyName] of legacyGames) if (legacyIds.includes(categoryId)) names.add(legacyName);
      }
    }
  } else {
    for (const [legacyIds, legacyName] of legacyGames)
      if (categoryIds.some((id) => legacyIds.includes(id))) names.add(legacyName);
  }
  return names.size === 1 ? [...names][0]! : null;
}

/** The parts joined, without cutting a word in half unless one word alone is too long. */
function shorten(parts: readonly (string | null)[], maximum: number) {
  const text = parts.filter(Boolean).join(" ").replace(/\s+/gu, " ").trim();
  if (text.length <= maximum) return text;
  const cut = text.slice(0, maximum + 1);
  const end = cut.lastIndexOf(" ");
  return (end > 0 ? cut.slice(0, end) : text.slice(0, maximum)).trimEnd();
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"]/gu, (character) => `&#${character.charCodeAt(0)};`);
}
