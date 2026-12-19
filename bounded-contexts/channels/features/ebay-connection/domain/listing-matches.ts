import { createHash } from "node:crypto";
import { EbaySetupError } from "./setup-material";
import type { ChannelExistingListingManaged } from "../../listing-composition/domain/contracts";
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

export type ListingCheckpoint = { census: string; checked: number; total: number; offers: EbayOffer[] };

export type Stock = Readonly<{
  listingId: string;
  itemId: string;
  revision: string;
  product: string | null;
  publishQuantity?: number;
  location: string;
  condition: string;
  graded: boolean;
  certificate: string | null;
  quantity: number;
  priceUsd: string | null;
  title: string;
  subtitle: string | null;
}>;

type Link = ChannelExistingListingManaged["data"];
export type Assignment = Link & { managed: boolean };
export type MatchScope = Readonly<{
  connectionId: string;
  bindingId: string;
  generation: number;
  setupGeneration: number;
  writable: boolean;
}>;
export type Scan = {
  connectionId: string;
  bindingId: string;
  setupGeneration: number;
  heldItems: string[];
  heldProducts: string[];
  unidentified: boolean;
  assigned: Assignment[];
  dismissed: string[];
  proof: string;
};
type Command =
  | { intent: "scan" }
  | { intent: "review" | "manage"; proof: string; choices: string[]; confirmUnknown?: boolean };

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function token(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}
export function parseMatchCommand(body: unknown): Command {
  if (!body || typeof body !== "object") throw new EbaySetupError("invalid-selection");
  const { intent, proof, choices, confirmUnknown } = body as Record<string, unknown>;
  if (intent === "scan" && Object.keys(body).length === 1) return { intent };
  if (
    (intent !== "review" && intent !== "manage") ||
    !token(proof) ||
    Object.keys(body).length !== (confirmUnknown === undefined ? 3 : 4) ||
    (confirmUnknown !== undefined && (intent !== "review" || typeof confirmUnknown !== "boolean")) ||
    !Array.isArray(choices) ||
    choices.length > 1000 ||
    !choices.every(token) ||
    new Set(choices).size !== choices.length ||
    (intent === "manage" && choices.length)
  )
    throw new EbaySetupError("invalid-selection");
  return { intent, proof, choices, confirmUnknown: confirmUnknown === true };
}

// The scan itself is the committed link. A publication identity is installed
// on the listing stream only after the seller approves the management preview.
export function matchEbayListings(
  scope: MatchScope,
  offers: readonly EbayOffer[],
  stock: readonly Stock[],
  previous: Scan | null,
  command: Command,
) {
  const prior = previous?.bindingId === scope.bindingId ? previous : null;
  const sameConnection = prior?.connectionId === scope.connectionId && prior.setupGeneration === scope.setupGeneration;
  const active = (prior?.assigned ?? []).filter((link) =>
    offers.some(
      (o) =>
        o.offerId === link.externalOfferId ||
        (o.listingId === link.externalListingId && o.variation === link.variation),
    ),
  );
  const ended = (prior?.assigned ?? []).filter(
    (link) => link.managed && link.connectionId === scope.connectionId && !active.includes(link),
  );
  const snapshot = digest([scope, offers, stock]);
  if (
    command.intent !== "scan" &&
    (!sameConnection ||
      !scope.writable ||
      command.proof !== prior.proof ||
      previous?.proof !==
        digest([
          snapshot,
          prior.assigned.map((link) => [link.externalOfferId, link.listingId, link.managed]),
          prior.dismissed,
        ]))
  )
    throw new EbaySetupError("generation-conflict");
  const selected = new Set(command.intent === "review" ? command.choices : []);
  const dismissed: string[] = [];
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
    const identity = stock.filter((item) =>
      offer.product
        ? item.product === offer.product
        : createHash("sha256").update(item.itemId).digest("hex") === offer.variation,
    );
    const candidates = identity.filter(
      (item) =>
        item.condition === offer.condition &&
        item.location === offer.location &&
        item.quantity === offer.quantity &&
        item.graded === Boolean(offer.certificate) &&
        item.certificate === offer.certificate,
    );
    const previousLink = active.find(
      (link) =>
        link.externalOfferId === offer.offerId ||
        (link.externalListingId === offer.listingId && link.variation === offer.variation),
    );
    const matched =
      previousLink &&
      candidates.find(
        (item) =>
          previousLink.externalListingId === offer.listingId &&
          previousLink.externalOfferId === offer.offerId &&
          previousLink.variation === offer.variation &&
          previousLink.listingId === item.listingId &&
          previousLink.inventoryItemId === item.itemId,
      );
    const available = candidates.filter(
      (item) => !active.some((link) => link.listingId === item.listingId || link.inventoryItemId === item.itemId),
    );
    const dismissal = digest([offer, identity.map((item) => [item.listingId, item.itemId])]);
    return { offer, base, duplicate, identity, candidates, previousLink, matched, available, dismissal };
  });
  const assigned: Assignment[] = [];
  const approved: Link[] = [];
  const heldItems = new Set<string>(),
    heldProducts = new Set<string>();
  let unidentified = false,
    priceChanges = 0,
    quantityChanges = 0,
    pending = 0;
  const visible = rows.map((row) => {
    const { offer, base, duplicate, identity, candidates, previousLink, matched, available, dismissal } = row;
    const display = (status: string) => ({ ...base, status, choices: [], leaveKey: null });
    const hold = () => {
      for (const item of candidates.length ? candidates : identity) heldItems.add(item.itemId);
      if (!identity.length && offer.product) heldProducts.add(offer.product);
      if (!offer.product && !identity.length && !previousLink) unidentified = true;
      if (previousLink) {
        heldItems.add(previousLink.inventoryItemId);
        assigned.push(previousLink);
      }
    };
    if (scope.writable && !offer.product && !identity.length && !previousLink) {
      if ((command.intent === "review" && command.confirmUnknown) || prior?.dismissed.includes(dismissal)) {
        dismissed.push(dismissal);
        return display("unmatched");
      }
      unidentified = true;
      return display("unknown");
    }
    // Once the seller manages this identity, price and stock changes are
    // updates to publish, not reasons to rematch it as a new offer.
    if (
      scope.writable &&
      !duplicate &&
      offer.supported &&
      previousLink?.managed &&
      previousLink.connectionId === scope.connectionId &&
      previousLink.externalOfferId === offer.offerId &&
      previousLink.externalListingId === offer.listingId &&
      previousLink.variation === offer.variation
    ) {
      assigned.push(previousLink);
      return display("managed");
    }
    if (!scope.writable || duplicate || !offer.supported || (previousLink && !matched)) {
      hold();
      return display(duplicate ? "duplicate" : "unsupported");
    }
    if (!previousLink && prior?.dismissed.includes(dismissal)) {
      dismissed.push(dismissal);
      return display("unmatched");
    }
    const unique =
      available.length === 1 &&
      !rows.some((other) => other !== row && other.available.some((item) => item.itemId === available[0]!.itemId));
    const choices = available.map((item) => ({ item, key: digest([snapshot, offer.offerId, item.listingId]) }));
    const chosen = choices.filter(({ key }) => selected.has(key));
    if (chosen.length > 1) throw new EbaySetupError("invalid-selection");
    const pick = matched ?? (unique ? available[0] : chosen[0]?.item);
    if (!pick) {
      const leaveKey = digest([snapshot, offer.offerId, "leave-unmatched", dismissal]);
      if (selected.delete(leaveKey)) {
        dismissed.push(dismissal);
        return display("unmatched");
      }
      hold();

      if (!choices.length) return { ...display("unmatched"), leaveKey };
      return {
        ...base,
        leaveKey,
        status: "review",
        choices: choices.map(({ item, key }) => ({
          key,
          title: item.title,
          subtitle: item.subtitle,
          quantity: item.quantity,
          priceUsd: item.priceUsd,
        })),
      };
    }
    if (chosen[0]) selected.delete(chosen[0].key);
    if (assigned.some((link) => link.inventoryItemId === pick.itemId || link.listingId === pick.listingId))
      throw new EbaySetupError("invalid-selection");
    const link: Link = {
      connectionId: scope.connectionId,
      bindingId: scope.bindingId,
      channelListingId: deriveChannelListingId(scope.connectionId, pick.listingId),
      listingId: pick.listingId,
      inventoryItemId: pick.itemId,
      externalListingId: offer.listingId,
      externalOfferId: offer.offerId,
      variation: offer.variation,
    };
    const alreadyManaged = previousLink?.connectionId === scope.connectionId && previousLink.managed;
    if (!alreadyManaged && command.intent === "manage") {
      if (!matched) throw new EbaySetupError("generation-conflict");
      approved.push(link);
    }
    const managed = alreadyManaged || command.intent === "manage";
    assigned.push({ ...link, managed });
    if (!managed) {
      pending++;
      if (pick.priceUsd === null || Number(pick.priceUsd) !== Number(offer.priceUsd)) priceChanges++;
      if ((pick.publishQuantity ?? pick.quantity) !== offer.quantity) quantityChanges++;
    }
    return display(managed ? "managed" : "linked");
  });
  if (selected.size || (command.intent === "manage" && !approved.length))
    throw new EbaySetupError("generation-conflict");
  const count = (status: string) => visible.filter((row) => row.status === status).length;
  const linked = count("linked") + count("managed"),
    needsReview = count("review"),
    unknown = count("unknown");
  const proof = digest([
    snapshot,
    assigned.map((link) => [link.externalOfferId, link.listingId, link.managed]),
    dismissed,
  ]);
  const scan: Scan = {
    connectionId: scope.connectionId,
    bindingId: scope.bindingId,
    setupGeneration: scope.setupGeneration,
    heldItems: [...heldItems].sort(),
    heldProducts: [...heldProducts].sort(),
    unidentified,
    assigned,
    dismissed,
    proof,
  };
  return {
    approved,
    ended,
    scan,
    screen: {
      found: visible.length,
      needsAccess: !scope.writable,
      linked,
      pending,
      priceChanges,
      quantityChanges,
      needsReview,
      unknown,
      untouched: visible.length - linked - needsReview,
      rows: visible,
      proof,
      held: unidentified || heldItems.size > 0 || heldProducts.size > 0,
      canReview: scope.writable && (unknown > 0 || visible.some((row) => row.leaveKey !== null)),
    },
  };
}
