import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createId, type AccountId, type CatalogItemId, type InventoryItemId } from "@chase-sets/primitives/typed-ids";
import { assert, normalizeOptionalText } from "../../../support/runtime-support/common";
import { loadAuthoritativeInventoryStockSnapshot } from "../../../support/runtime-support/stock-snapshot";
import { decideInventoryItem, initialInventoryItemState, type InventoryItemEvent } from "../domain/domain";
import { carriedReceipt, lastReceived, type SlabCorrectionRefusal } from "../domain/slab-correction";
import type { InventoryCatalogItemServices } from "../integrations/catalog/runtime";
import { slabChoices, type SlabChoice } from "../integrations/catalog/slab-choices";
import { findCertifiedSlabs, namesOneCard } from "../read-model/certified-slabs";
import { applyItemEvents, CertificateInUseError } from "./certificate-claim";
import { correctedItemOf, maximumCorrectedItems } from "./corrected-item";
import { correctionStream, readReceiptHistory } from "./receipt-history";

type Item = Readonly<{ accountId: string; itemId: string }>;

/** Marketplace's side: the listings of a card. */
export type SlabCorrectionListings = Readonly<{
  /** Whether the card has an open listing, and whether a draft can be made again from one that was withdrawn. */
  readListing: (item: Item & Readonly<{ earlierItemIds: readonly string[] }>) => Promise<CardListing>;
  /** Withdraws every listing of the card. Answers with the ids of all it ever had. */
  withdrawListings: (item: Item, context: EventStoreContext) => Promise<readonly string[]>;
  /**
   * Makes a draft from the listing that was withdrawn last, at its price and with its photos. A repeat answers with
   * the same draft and brings the photos that are not there yet.
   */
  remakeDraft: (
    item: Item & Readonly<{ earlierItemIds: readonly string[] }>,
    context: EventStoreContext,
  ) => Promise<CardListing>;
}>;
export type CardListing = Readonly<{
  /** Its open listing. */
  listingId: string | null;
  /** A draft can be made from an earlier listing, or the draft that was made still lacks that listing's photos. */
  unfinished: boolean;
}>;

/** Channels' side: where else the card is for sale. */
export type SlabCorrectionChannels = Readonly<{
  readChannels: (card: Item & CardNumbers) => Promise<CardChannels>;
  /**
   * Asks that once more right before the card moves. When nothing stands against it, what keeps the card off sale because
   * of its eBay listing also counts for the item it is about to become, from before that item exists.
   */
  prepareItem: (
    move: CardNumbers &
      Readonly<{ accountId: string; fromItemId: string; toItemId: string; withdrawnListingIds: readonly string[] }>,
  ) => Promise<SlabCorrectionRefusal | null>;
  /** What is left on a channel of the items the card was before. */
  readEarlierItems: (card: CardPast) => Promise<CardChannelsPast>;
  /** An eBay listing this card was added from sells the corrected item from now on, unless a sale of it is open. */
  moveAddedListing: (card: CardPast) => Promise<CardChannelsPast>;
}>;
/** The certification numbers a listing of the card can have: the one it has and the one it gets. */
type CardNumbers = Readonly<{ certificationNumbers: readonly (string | null)[] }>;
type CardPast = Item & Readonly<{ earlierItemIds: readonly string[] }>;
export type CardChannelsPast = Readonly<{
  /** The eBay listing it was added from still names an earlier item. */
  behind: boolean;
}>;
export type CardChannels = Readonly<{
  /** Why the card can't be corrected while that is so. */
  refusal: SlabCorrectionRefusal | null;
  /** It was added from the seller's own eBay listing, which Chase Sets does not change. */
  ownListing: boolean;
  /** The connected eBay account where the seller can check this card's listings. */
  ebayConnectionId: string | null;
}>;

export type SlabCorrectionPorts = Readonly<{ listings: SlabCorrectionListings; channels: SlabCorrectionChannels }>;

export type SlabCorrectionView = Readonly<{
  title: string | null;
  subtitle: string | null;
  company: string;
  grade: string;
  certificationNumber: string | null;
  /** The companies and grades this card can have. `current` marks the one it has now. */
  choices: readonly (Pick<SlabChoice, "companyOptionId" | "company" | "gradeOptionId" | "grade"> &
    Readonly<{ current: boolean }>)[];
  /** Why its details can't be changed, or null when they can. */
  refusal: SlabCorrectionRefusal | null;
  /** The items the card was before and became, when its details were corrected. */
  earlierItemId: string | null;
  laterItemId: string | null;
  listing: CardListing;
  channels: Pick<CardChannels, "ownListing" | "ebayConnectionId">;
}>;
export type SlabCorrectionResult =
  | Readonly<{ outcome: "refused"; reason: SlabCorrectionRefusal; itemId?: string }>
  | Readonly<{ outcome: "corrected"; itemId: string; listing: CardListing }>;

export type SlabCorrectionServices = Readonly<{
  /** Null when the account has no such item, or it is not a graded card. */
  readSlabCorrection: (item: Item, context: EventStoreContext) => Promise<SlabCorrectionView | null>;
  /**
   * Gives a graded card its right company, grade or certification number. Those are part of what the item is, so the
   * card moves to a new item in one step, with its cost, purchase date and location. Refused while it is for sale on a
   * channel, or may be, except for the seller's own eBay listing it was added from. Its listing here ends first, so nothing
   * under the wrong grade can go back on sale.
   *
   * The item it moves from names the new one, so asking again goes on where the last try stopped.
   */
  correctSlab: (
    correction: Item & Readonly<{ companyOptionId: string; gradeOptionId: string; certificationNumber: string | null }>,
    context: EventStoreContext,
  ) => Promise<SlabCorrectionResult | null>;
  /** Makes the card's draft again after its listing was withdrawn, or finishes one that lacks its photos. */
  remakeSlabDraft: (item: Item, context: EventStoreContext) => Promise<CardListing | null>;
}>;

const maximumAppends = 3;
const streamOf = (itemId: string) => `inventory.item-${itemId}`;
const nothingListed: CardListing = { listingId: null, unfinished: false };
const nothingLeft: CardChannelsPast = { behind: false };
/** As numbers are compared in stock: without spaces, a leading # or a difference of case. */
const sameNumber = (one: string, other: string) => {
  const [left, right] = [one, other].map((number) =>
    number.normalize("NFKC").toUpperCase().replace(/\s/gu, "").replace(/^#/u, ""),
  );
  return left === right;
};

export function createSlabCorrectionServices(
  deps: Readonly<{
    db: PgQueryable;
    eventStore: EventStore;
    catalogItems: Pick<InventoryCatalogItemServices, "getCatalogItem">;
    transaction: <T>(context: EventStoreContext, work: () => Promise<T>) => Promise<T>;
    ports: SlabCorrectionPorts;
  }>,
): SlabCorrectionServices {
  const { listings, channels } = deps.ports;

  async function load({ accountId, itemId }: Item) {
    const events = await readCompleteStream(deps.eventStore, { streamId: streamOf(itemId) });
    const state = applyItemEvents(events);
    if (state.id !== itemId || state.accountId !== accountId) return null;
    return {
      events,
      state,
      earlierItemId: correctedFrom(events[0]!),
      laterItemId: correctedItemOf(events),
    };
  }
  type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

  async function earlierItems(accountId: string, item: Loaded) {
    const found: string[] = [];
    for (let next = item.earlierItemId; next && found.length < maximumCorrectedItems; ) {
      found.push(next);
      next = (await load({ accountId, itemId: next }))?.earlierItemId ?? null;
    }
    return found;
  }

  async function heldQuantity(item: Item, { events, state }: Loaded, context: EventStoreContext) {
    const aggregate = { state, version: events.length };
    const { heldQuantity } = await loadAuthoritativeInventoryStockSnapshot({
      db: deps.db,
      eventStore: deps.eventStore,
      itemRepository: { load: async () => aggregate },
      itemAggregate: aggregate,
      itemId: item.itemId,
      accountId: item.accountId as AccountId,
      context,
    });
    return heldQuantity;
  }

  async function refusalOf(item: Item, loaded: Loaded, context: EventStoreContext) {
    const { gradedCard, totalQuantity } = loaded.state;
    if (!gradedCard) return "not-graded";
    if (totalQuantity === 0) return loaded.laterItemId ? "already-corrected" : "none-in-stock";
    if (totalQuantity > 1) return "several";
    return (await heldQuantity(item, loaded, context)) > 0 ? "held" : null;
  }

  const choicesOf = ({ state }: Loaded, schema: Parameters<typeof slabChoices>[1]) =>
    slabChoices(state.catalogItemId!, schema, state.selectedOptions);

  /** The exact product and slab these details make of the same card, or null when it can't be one. */
  async function identify(
    loaded: Loaded,
    chosen: Readonly<{ companyOptionId: string; gradeOptionId: string; certificationNumber: string | null }>,
  ) {
    const card = await deps.catalogItems.getCatalogItem(loaded.state.catalogItemId!);
    const choice = choicesOf(loaded, card?.product_schema ?? null).find(
      ({ companyOptionId, gradeOptionId }) =>
        companyOptionId === chosen.companyOptionId && gradeOptionId === chosen.gradeOptionId,
    );
    return choice
      ? {
          productId: choice.productId,
          selection: choice.selection,
          gradedCard: {
            gradingCompany: choice.company,
            grade: choice.grade,
            certificationNumber: normalizeOptionalText(chosen.certificationNumber),
            population: null,
            conditionDescriptors: [],
          },
        }
      : null;
  }
  type Slab = NonNullable<Awaited<ReturnType<typeof identify>>>;
  const isThe = ({ state }: Loaded, slab: Slab) =>
    state.productId === slab.productId &&
    (state.gradedCard?.certificationNumber ?? null) === slab.gradedCard.certificationNumber;

  async function certificateIsFree(accountId: string, { state }: Loaded, { gradedCard }: Slab) {
    const { gradingCompany, certificationNumber } = gradedCard;
    if (
      !certificationNumber ||
      !namesOneCard(certificationNumber) ||
      (sameNumber(state.gradedCard?.certificationNumber ?? "", certificationNumber) &&
        state.gradedCard?.gradingCompany === gradingCompany)
    )
      return true;
    const known = await findCertifiedSlabs(deps.db, { accountId, certificationNumbers: [certificationNumber] });
    return !known.some((slab) => slab.gradingCompany.toUpperCase() === gradingCompany.toUpperCase());
  }

  /** One card leaves the item and comes into a new one, together or not at all. Storing it checks the certificate. */
  async function move(
    item: Item,
    slab: Slab,
    itemId: InventoryItemId,
    context: EventStoreContext,
  ): Promise<string | SlabCorrectionRefusal> {
    const loaded = await load(item);
    if (!loaded) return "none-in-stock";
    if (loaded.laterItemId) return loaded.laterItemId;
    const { state, events } = loaded;
    const held = await heldQuantity(item, loaded, context);
    if (state.totalQuantity !== 1) return state.totalQuantity ? "several" : "none-in-stock";
    if (held > 0) return "held";

    const { current, correctionVersion } = await readReceiptHistory(deps.eventStore, item.itemId, item.accountId);
    const carried = carriedReceipt(
      events,
      new Map([...current.values()].map((cost) => [cost.receiptId, cost.receipt])),
    );
    const receivedId = lastReceived(events)?.eventId;
    const cost = [...current.values()].find(({ receiptId }) => receiptId === receivedId);
    const { gradingCompany, grade, certificationNumber } = slab.gradedCard;
    const [left] = decideInventoryItem(state, {
      type: "AdjustInventoryItemQuantity",
      quantityDelta: -1,
      heldQuantity: held,
      reason: "Card details corrected",
      reasonCode: "correction",
      note: [gradingCompany, grade, certificationNumber].filter(Boolean).join(" "),
    });
    const [created] = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      itemId,
      accountId: item.accountId as AccountId,
      catalogItemId: state.catalogItemId as CatalogItemId,
      productId: slab.productId,
      selectedOptions: slab.selection,
      gradedCard: slab.gradedCard,
      storageLocationId: state.storageLocationId!,
      totalQuantity: 1,
      ...carried,
      commandOccurredAt: new Date().toISOString(),
    });
    const stored = (event: InventoryItemEvent, link: Readonly<Record<string, unknown>>) => [
      { eventType: event.type, payload: { ...event.data, ...link } },
    ];
    await deps.eventStore.appendToStreams!([
      {
        streamId: streamOf(item.itemId),
        expectedVersion: events.length,
        events: stored(left!, { correctedToItemId: itemId }),
        context,
      },
      {
        streamId: streamOf(itemId),
        expectedVersion: "no_stream",
        events: stored(created!, {
          correctedFromItemId: item.itemId,
          ...(cost ? { correctedFromReceipt: { receiptId: cost.receiptId, entryId: cost.entryId } } : {}),
        }),
        context,
      },
      // No event: a cost changed since it was read stops the move, which then carries the new one.
      { streamId: correctionStream(item.itemId), expectedVersion: correctionVersion, events: [], context },
    ]);
    return itemId;
  }

  async function moveOnce(
    item: Item,
    slab: Slab,
    known: CardNumbers & Readonly<{ withdrawnListingIds: readonly string[] }>,
    context: EventStoreContext,
  ): Promise<string | SlabCorrectionRefusal> {
    const itemId = createId("inv") as InventoryItemId;
    const refusal = await channels.prepareItem({
      accountId: item.accountId,
      fromItemId: item.itemId,
      toItemId: itemId,
      ...known,
    });
    // The same correction sent twice at once may have moved it by now.
    if (refusal) return (await load(item))?.laterItemId ?? refusal;
    for (let attempt = 1; ; attempt += 1)
      try {
        return await deps.transaction(context, () => move(item, slab, itemId, context));
      } catch (error) {
        // The same correction sent twice at once finds its own number in use by the item it just made.
        if (error instanceof CertificateInUseError) return (await load(item))?.laterItemId ?? "certificate";
        // A hold, a sale or another correction came first. What the item is now decides.
        if (attempt === maximumAppends || !isConcurrencyConflict(error)) throw error;
      }
  }

  /** The card is moved whatever happens here, and every step can be asked for again. */
  async function follow(accountId: string, itemId: string, context: EventStoreContext): Promise<CardListing> {
    const loaded = await load({ accountId, itemId });
    // Corrected again since: what is left belongs to the later item.
    if (!loaded || loaded.laterItemId) return nothingListed;
    const card = { accountId, itemId, earlierItemIds: await earlierItems(accountId, loaded) };
    const past = card.earlierItemIds.length ? await channels.moveAddedListing(card) : nothingLeft;
    const listing = await listings.remakeDraft(card, context);
    return { ...listing, unfinished: listing.unfinished || past.behind };
  }

  async function corrected(
    accountId: string,
    itemId: string,
    context: EventStoreContext,
  ): Promise<SlabCorrectionResult> {
    try {
      return { outcome: "corrected", itemId, listing: await follow(accountId, itemId, context) };
    } catch (error) {
      console.warn("[inventory] a corrected card still needs its draft listing", {
        itemId,
        error: error instanceof Error ? error.name : "unknown",
      });
      return { outcome: "corrected", itemId, listing: { listingId: null, unfinished: true } };
    }
  }

  return {
    readSlabCorrection: async (item, context) => {
      const loaded = await load(item);
      if (!loaded?.state.gradedCard) return null;
      const { catalogItemId, productId, gradedCard } = loaded.state;
      const card = await deps.catalogItems.getCatalogItem(catalogItemId!);
      const past = { ...item, earlierItemIds: await earlierItems(item.accountId, loaded) };
      const listing = await listings.readListing(past);
      const left = past.earlierItemIds.length ? await channels.readEarlierItems(past) : nothingLeft;
      const { refusal, ownListing, ebayConnectionId } = await channels.readChannels({
        ...item,
        certificationNumbers: [gradedCard.certificationNumber ?? null],
      });
      return {
        title: card?.title ?? null,
        subtitle: card?.subtitle ?? null,
        company: gradedCard.gradingCompany,
        grade: gradedCard.grade,
        certificationNumber: gradedCard.certificationNumber ?? null,
        choices: choicesOf(loaded, card?.product_schema ?? null).map((choice) => ({
          companyOptionId: choice.companyOptionId,
          company: choice.company,
          gradeOptionId: choice.gradeOptionId,
          grade: choice.grade,
          current: choice.productId === productId,
        })),
        refusal: (await refusalOf(item, loaded, context)) ?? refusal,
        earlierItemId: loaded.earlierItemId,
        laterItemId: loaded.laterItemId,
        listing: {
          ...listing,
          unfinished: loaded.state.totalQuantity > 0 && (listing.unfinished || left.behind),
        },
        channels: { ownListing, ebayConnectionId },
      };
    },

    correctSlab: async (correction, context) => {
      const { accountId, itemId } = correction;
      assert(context.audit.forAccountId === accountId, "Inventory mutation is not authorized.");
      const item = { accountId, itemId };
      const loaded = await load(item);
      if (!loaded) return null;
      const refused = (reason: SlabCorrectionRefusal): SlabCorrectionResult => ({ outcome: "refused", reason });
      if (!loaded.state.gradedCard) return refused("not-graded");
      const slab = await identify(loaded, correction);
      /** What the card became, when that is what was asked for. Another correction may have come first. */
      const became = async (laterItemId: string): Promise<SlabCorrectionResult> => {
        const later = await load({ accountId, itemId: laterItemId });
        return slab && later && isThe(later, slab)
          ? corrected(accountId, laterItemId, context)
          : { outcome: "refused", reason: "already-corrected", itemId: laterItemId };
      };
      if (loaded.laterItemId) return became(loaded.laterItemId);
      // All of this is asked before a listing is touched, and again in the step that moves the card.
      const refusal = await refusalOf(item, loaded, context);
      if (refusal) return refused(refusal);
      if (!slab) return refused("card");
      if (isThe(loaded, slab)) return refused("unchanged");
      if (!(await certificateIsFree(accountId, loaded, slab))) return refused("certificate");
      const certificationNumbers = [
        loaded.state.gradedCard.certificationNumber ?? null,
        slab.gradedCard.certificationNumber,
      ];
      const elsewhere = await channels.readChannels({ ...item, certificationNumbers });
      if (elsewhere.refusal) return refused(elsewhere.refusal);

      const withdrawnListingIds = await listings.withdrawListings(item, context);
      const moved = await moveOnce(item, slab, { certificationNumbers, withdrawnListingIds }, context);
      return moved.startsWith("inv_") ? became(moved) : refused(moved as SlabCorrectionRefusal);
    },

    remakeSlabDraft: async (item, context) => {
      assert(context.audit.forAccountId === item.accountId, "Inventory mutation is not authorized.");
      const loaded = await load(item);
      if (!loaded?.state.gradedCard || loaded.state.totalQuantity < 1) return null;
      return follow(item.accountId, item.itemId, context);
    },
  };
}

function correctedFrom({ payload }: StoredEvent): string | null {
  return typeof payload.correctedFromItemId === "string" ? payload.correctedFromItemId : null;
}

const isConcurrencyConflict = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
