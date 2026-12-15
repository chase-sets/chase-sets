import { createHash } from "node:crypto";
import { EbaySetupError } from "./setup-material";
import type { ChannelExistingListingLinked } from "../../listing-composition/domain/contracts";
import { deriveChannelListingId } from "../../listing-composition/domain/canonical";

export type EbayOffer = Readonly<{
  listingId: string;
  offerId: string;
  variation: string;
  title: string | null;
  product: string | null;
  location: string | null;
  condition: string | null;
  certificate: string | null;
  quantity: number | null;
  priceUsd: string | null;
  supported: boolean;
}>;

export type Stock = Readonly<{
  listingId: string;
  itemId: string;
  revision: string;
  product: string;
  location: string;
  condition: string;
  graded: boolean;
  certificate: string | null;
  quantity: number;
  priceUsd: string | null;
  title: string;
  subtitle: string | null;
}>;

type Link = ChannelExistingListingLinked["data"];
export type MatchScope = Readonly<{
  connectionId: string;
  bindingId: string;
  generation: number;
  setupGeneration: number;
  writable: boolean;
}>;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function parseChoices(body: unknown): string[] {
  if (!body || typeof body !== "object" || Object.keys(body).length !== 1)
    throw new EbaySetupError("invalid-selection");
  const choices: unknown = Reflect.get(body, "choices");
  if (
    !Array.isArray(choices) ||
    choices.length > 100 ||
    choices.some((key) => typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) ||
    new Set(choices).size !== choices.length
  )
    throw new EbaySetupError("invalid-selection");
  return choices;
}

// A choice is only a reference to an eligible pair in this exact observation.
// Never take a listing, item, quantity or a claim of write access from a form.
export function matchEbayListings(
  scope: MatchScope,
  offers: readonly EbayOffer[],
  stock: readonly Stock[],
  existing: readonly Link[],
  choices: readonly string[],
  commit: boolean,
) {
  const snapshot = digest([scope, offers, stock]);
  const selected = new Set(choices);
  const links: Link[] = [];
  const rows = offers.map((offer) => {
    const base = {
      title: offer.title,
      quantity: offer.quantity,
      priceUsd: offer.priceUsd,
      certificate: offer.certificate,
    };
    const duplicate = offers.some(
      (other) =>
        other !== offer &&
        ((offer.certificate && offer.certificate === other.certificate) ||
          (other.listingId === offer.listingId && other.variation === offer.variation)),
    );
    const candidates = stock
      .filter(
        (item) =>
          item.product === offer.product &&
          item.condition === offer.condition &&
          item.location === offer.location &&
          item.quantity === offer.quantity &&
          item.graded === Boolean(offer.certificate) &&
          item.certificate === offer.certificate,
      )
      .map((item) => ({ item, key: digest([snapshot, offer.offerId, item.listingId]) }));
    const prior = existing.find(
      (link) =>
        link.externalOfferId === offer.offerId ||
        (link.externalListingId === offer.listingId && link.variation === offer.variation),
    );
    const matched = candidates.find(
      ({ item }) =>
        prior &&
        prior.connectionId === scope.connectionId &&
        prior.externalListingId === offer.listingId &&
        prior.variation === offer.variation &&
        prior.externalOfferId === offer.offerId &&
        prior.listingId === item.listingId &&
        prior.inventoryItemId === item.itemId,
    );
    const available = candidates.filter(
      ({ item }) => !existing.some((link) => link.listingId === item.listingId || link.inventoryItemId === item.itemId),
    );
    return { offer, base, duplicate, prior, matched, available, candidates };
  });

  const review = rows.map(({ offer, base, duplicate, prior, matched, available }) => {
    const held = (status: "unsupported" | "unmatched" | "duplicate" | "linked" | "exact") => ({
      ...base,
      status,
      choices: [],
    });
    if (duplicate) return held("duplicate");
    if (!scope.writable || !offer.supported) return held("unsupported");
    if (prior) {
      if (!matched) return held("unmatched");
      // Repeating a committed choice is safe even before the projection catches up.
      selected.delete(matched.key);
      return held("linked");
    }
    if (!available.length) return held("unmatched");
    const unique =
      available.length === 1 &&
      !rows.some(
        (other) =>
          other.offer !== offer && other.available.some(({ item }) => item.itemId === available[0]!.item.itemId),
      );
    const chosen = available.filter(({ key }) => selected.has(key));
    if (chosen.length > 1) throw new EbaySetupError("invalid-selection");
    const pick = unique ? available[0] : chosen[0];
    if (!pick)
      return {
        ...base,
        status: "review" as const,
        choices: available.map(({ item, key }) => ({
          key,
          title: item.title,
          subtitle: item.subtitle,
          quantity: item.quantity,
          priceUsd: item.priceUsd,
        })),
      };
    if (!commit) return held("exact");
    if (links.some((link) => link.inventoryItemId === pick.item.itemId || link.listingId === pick.item.listingId))
      throw new EbaySetupError("invalid-selection");
    selected.delete(pick.key);
    links.push({
      connectionId: scope.connectionId,
      bindingId: scope.bindingId,
      channelListingId: deriveChannelListingId(scope.connectionId, pick.item.listingId),
      listingId: pick.item.listingId,
      inventoryItemId: pick.item.itemId,
      externalListingId: offer.listingId,
      externalOfferId: offer.offerId,
      variation: offer.variation,
    });
    return held("linked");
  });
  if (selected.size) throw new EbaySetupError("generation-conflict");
  // Drop alternatives already consumed by this bulk choice before returning the new screen.
  const visible = review.map((row, index) => {
    if (!links.length || row.status !== "review") return row;
    const choices = row.choices.filter((choice) => {
      const item = rows[index]!.available.find(({ key }) => key === choice.key)!.item;
      return !links.some((link) => link.inventoryItemId === item.itemId);
    });
    return choices.length ? { ...row, choices } : { ...row, status: "unmatched" as const, choices };
  });
  const count = (status: string) => visible.filter((row) => row.status === status).length;
  const linked = count("linked"),
    exact = count("exact"),
    needsReview = count("review");
  // Held offers with partial evidence must not look like proof that the stock
  // is unlisted. Reserve only their candidates, or that Catalog reference when
  // no candidate can yet be identified. Missing links never free their stock.
  const heldItems = new Set<string>();
  const heldProducts = new Set<string>();
  const assigned: { itemId: string; listingId: string }[] = [];
  for (const [index, row] of rows.entries()) {
    if (visible[index]!.status === "linked") continue;
    for (const { item } of row.candidates) heldItems.add(item.itemId);
    if (!row.candidates.length && row.offer.product) heldProducts.add(row.offer.product);
  }
  for (const link of [...existing, ...links]) {
    if (!rows.some((row, index) => row.offer.offerId === link.externalOfferId && visible[index]!.status === "linked")) {
      heldItems.add(link.inventoryItemId);
    } else assigned.push({ itemId: link.inventoryItemId, listingId: link.listingId });
  }
  const scan = {
    connectionId: scope.connectionId,
    bindingId: scope.bindingId,
    setupGeneration: scope.setupGeneration,
    heldItems: [...heldItems].sort(),
    heldProducts: [...heldProducts].sort(),
    assigned: assigned.sort((left, right) => (left.itemId < right.itemId ? -1 : 1)),
  };
  return {
    links,
    scan,
    screen: {
      found: visible.length,
      needsAccess: !scope.writable && visible.length > 0,
      linked,
      exact,
      needsReview,
      untouched: visible.length - linked - exact - needsReview,
      rows: visible,
    },
  };
}
