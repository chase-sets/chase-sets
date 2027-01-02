import { createHash, randomUUID } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  tcgplayerSharedPrinting,
  tcgplayerSharedProductKey,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import {
  readTcgplayerSkuFacts,
  type TcgplayerSkuFacts,
  type TcgplayerSkuObservation,
} from "@chase-sets/tcgplayer-market-observations/sku-facts";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import type { InventoryCatalogItemServices } from "../../inventory-items/integrations/catalog/runtime";
import {
  readStoredSchema,
  type InventoryProductOption,
  type InventorySelectedOptionEntry,
} from "../../inventory-items/integrations/catalog/versioning";
import {
  channelSkuPrintingConfirmationDimensionId,
  resolveChannelSku,
  type ChannelSkuCatalogTarget,
  type ChannelSkuFormAssertion,
  type ChannelSkuResolution,
} from "../domain/resolution";
import { channelSkuHeldReason, isUnreadChannelSku, type ChannelSkuHeldReason } from "../domain/seller-copy";
import {
  claimChannelSkuLinksWithFacts,
  claimDueChannelSkuLinks,
  claimDueChannelSkuLinksForOneProduct,
  countChannelSkuLinks,
  deferChannelSkuLink,
  forgetChannelSkuFacts,
  hasChannelSkuLinks,
  hasMatchingChannelSkuLinks,
  holdsGradedChannelSkuUnit,
  listChannelSkuLinks,
  openChannelSkuLinks,
  readChannelSkuFormAssertion,
  recordChannelSkuReviewLookPage,
  seesEveryHeldChannelSku,
  readChannelSkuLabels,
  readChannelSkuLink,
  readChannelSkuLinks,
  readDecidedChannelSkuProducts,
  readMatchedChannelSkuLinks,
  readMatchedChannelSkuNames,
  readMatchedProductSkus,
  readTcgplayerProductIdsForSkus,
  refuseChannelSkuCandidate,
  reopenHeldOutChannelSkuPrintings,
  reopenRawChannelSkuForms,
  reopenSettledChannelSkuPrintingQuestions,
  setChannelSkuFormAssertion,
  setChannelSkuLinkIgnored,
  writeChannelSkuResolution,
  writeChannelSkuResolutionUnderAssertion,
  type ChannelSkuLinkCounts,
  type ChannelSkuLinkRow,
  type ChannelSkuLinkWrite,
  type ChannelSkuListing,
  type ChannelSkuPrintingRefusal,
} from "../read-model/store";

export type { ChannelSkuListing } from "../read-model/store";

type CatalogReads = Pick<
  InventoryCatalogItemServices,
  "getCatalogItem" | "getExternalProductReference" | "getExternalCatalogItemReference"
>;
export type InventoryChannelSkuLinkDeps = Readonly<{
  db: PgTransactionalPool;
  catalogItems: CatalogReads;
  now?: () => string;
}>;

/** What the connector reports for one claimed SKU; `incomplete` covers throttles, lost sessions and timeouts. */
export type ChannelSkuEnrichmentOutcome = TcgplayerSkuObservation | Readonly<{ kind: "incomplete" }>;
/** `claim` is echoed from the work item; a result for an older claim of the SKU is stale. */
export type ChannelSkuEnrichmentResult = Readonly<{
  skuId: string;
  evidenceDigest: string;
  claim: number;
  outcome: ChannelSkuEnrichmentOutcome;
}>;
/**
 * `productId` is the TCGplayer product whose detail the connector reads to observe the SKU: the one
 * the Catalog mirror says it belongs to, or that of a card the listing resembles. Null when there is
 * none to read.
 */
export type ChannelSkuEnrichmentWork = Readonly<{
  skuId: string;
  evidenceDigest: string;
  claim: number;
  productLine: string;
  setName: string;
  productId: string | null;
}>;

export type ChannelSkuReviewAction =
  | Readonly<{
      kind: "choose-option";
      dimensionId: string;
      dimensionName: string;
      options: readonly Readonly<{ optionId: string; label: string }>[];
    }>
  | Readonly<{ kind: "ignore" }>
  | Readonly<{ kind: "include-again" }>;
export type ChannelSkuReviewItem = Readonly<{
  skuId: string;
  revision: number;
  listing: ChannelSkuListing;
  /** `linked` is a matched SKU the seller answered a question about. */
  reason: ChannelSkuHeldReason | "linked";
  action: ChannelSkuReviewAction;
  /** What the seller answered about the SKU, in order. Only a SKU they can start over has it. */
  answers?: readonly string[];
}>;
/**
 * `all-set` and `none-linked` both mean nothing needs the seller, and excluded SKUs may still be
 * counted; `none-linked` says that not one listing is linked, so it is never reported as done.
 */
export type ChannelSkuReviewStatus = "nothing-yet" | "matching" | "needs-you" | "none-linked" | "all-set";
/**
 * The seller's one account-level answer about form. `awaiting` SKUs are held on it as a single
 * question, never one per SKU; `assertion` is null when unanswered or revoked.
 */
export type ChannelSkuFormStatement = Readonly<{
  assertion: ChannelSkuFormAssertion | null;
  assertedAt: string | null;
  revision: number;
  awaiting: number;
}>;
/**
 * A page of one review list. On the awaiting list, `look` is the reviewer's look this page was
 * recorded in (null when it continues none), and `lookComplete` whether that look has now shown
 * them every page, which "the rest are raw" needs.
 */
export type ChannelSkuReviewPage = Readonly<{
  items: readonly ChannelSkuReviewItem[];
  nextCursor: string | null;
  look?: string | null;
  lookComplete?: boolean;
}>;

/** What became of one SKU in an answer for many: confirmed, changed since the seller's page, or why it needs a look. */
export type ChannelSkuPrintingOutcome = "confirmed" | "changed" | ChannelSkuPrintingRefusal;

export type ChannelSkuReview = Readonly<{
  status: ChannelSkuReviewStatus;
  counts: ChannelSkuLinkCounts;
  form: ChannelSkuFormStatement;
  needsYou: Readonly<{ items: readonly ChannelSkuReviewItem[]; nextCursor: string | null }>;
}>;
const formAssertions = new Set<string>(["all-raw", "some-graded", "raw-except-marked"]);

const SKU_ID = /^[1-9]\d{0,15}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const EXPORT_SEQUENCE = /^[1-9]\d{0,18}$/;
const MAX_LISTED = 100_000;
const OPEN_CHUNK = 5_000;
const MAX_CLAIM = 500;
const MAX_PAGE = 100;
const LOOK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REMATCH_BATCH = 50;
const REMATCH_LEASE_SECONDS = 600;
const RETRY_BASE_SECONDS = 60;
const RETRY_CEILING_SECONDS = 6 * 60 * 60;
const listingFields = ["productLine", "setName", "productName", "number", "condition"] as const;

function invalid(message: string): never {
  throw new InventoryDomainError(message);
}

function listingValue(value: unknown): string {
  if (typeof value !== "string" || value.length > 256) invalid("Channel SKU listing evidence is invalid.");
  return value.trim();
}

/** Row evidence only describes the listing to the seller and fingerprints change; it never links a Product. */
export function channelSkuEvidenceDigest(listing: ChannelSkuListing): string {
  return createHash("sha256")
    .update(JSON.stringify(listingFields.map((field) => listing[field])), "utf8")
    .digest("hex");
}

export function channelSkuRetryDelaySeconds(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 16);
  return Math.min(RETRY_BASE_SECONDS * 2 ** exponent, RETRY_CEILING_SECONDS);
}

/** Only a Catalog label is shown to a seller; an option without one cannot be offered as a choice. */
function sellerOptions(options: readonly InventoryProductOption[]) {
  return options.flatMap((option) => {
    const label = typeof option.label === "string" ? option.label.trim() : "";
    return label ? [{ optionId: option.optionId, label }] : [];
  });
}

/** `targetItemId` is the Catalog Item the facts were checked against, kept on an exclusion so a Catalog change can reopen it. */
function writeFor(
  facts: TcgplayerSkuFacts,
  resolution: ChannelSkuResolution,
  targetItemId: string | null,
): ChannelSkuLinkWrite {
  if (resolution.kind === "matched") {
    return {
      state: "matched",
      facts,
      catalogItemId: resolution.catalogItemId,
      productId: resolution.productId,
      selectedOptions: resolution.selectedOptions,
      formEvidence: resolution.formEvidence,
    };
  }
  if (resolution.kind === "needs-you") {
    return {
      state: "needs-you",
      facts,
      reason: resolution.question,
      catalogItemId: resolution.catalogItemId,
      dimensionId: resolution.dimensionId,
      questionOptions: resolution.optionIds,
      selectedOptions: resolution.selectedOptions,
      rawCandidate: resolution.rawCandidate,
    };
  }
  return { state: "excluded", facts, reason: resolution.reason, catalogItemId: targetItemId };
}

export function createInventoryChannelSkuLinkRuntime(deps: InventoryChannelSkuLinkDeps) {
  const now = deps.now ?? (() => new Date().toISOString());

  /**
   * The Catalog Item the SKU's TCGplayer product names. TCGplayer lists several printings of a card
   * under one product (a foil under its nonfoil's, a 1st Edition under its Unlimited's), so such a
   * SKU means its printing's own active Item when Catalog has one.
   */
  async function productReference(facts: TcgplayerSkuFacts) {
    const printing = tcgplayerSharedPrinting(facts.printing);
    if (printing !== null) {
      const shared = await deps.catalogItems.getExternalCatalogItemReference(
        "tcgplayer",
        tcgplayerSharedProductKey(facts.productId, printing),
      );
      const item = shared ? await deps.catalogItems.getCatalogItem(shared.catalog_item_id) : null;
      if (item?.status === "active") return shared;
    }
    return deps.catalogItems.getExternalCatalogItemReference("tcgplayer", `product:${facts.productId}`);
  }

  async function catalogTarget(facts: TcgplayerSkuFacts): Promise<ChannelSkuCatalogTarget | null> {
    const exact = await deps.catalogItems.getExternalProductReference("tcgplayer", `sku:${facts.skuId}`);
    const product = await productReference(facts);
    const catalogItemId = exact?.catalog_item_id ?? product?.catalog_item_id;
    if (!catalogItemId) return null;
    const item = await deps.catalogItems.getCatalogItem(catalogItemId);
    if (!item) return null;
    return {
      catalogItemId: item.catalog_item_id,
      status: item.status,
      languageCode: item.language_code,
      productSchema: item.product_schema,
      exactSelection: exact ? exact.selected_options : null,
      productReferenceCatalogItemId: product?.catalog_item_id ?? null,
      cardVariant: item.card_variant ?? null,
      cardNumber: item.card_number ?? null,
      blueprintId: item.blueprint_id,
    };
  }

  /**
   * Resolves against the seller's form statement and writes while holding it, so a statement
   * changed in between is never applied over; the SKU is then resolved again against the new one.
   * Each attempt reads the statement before graded stock, and a raw match is rechecked against
   * graded stock under the statement lock before it is written, so graded stock that arrives while
   * the SKU is being resolved is never matched as raw. Each attempt also reads the Catalog Item
   * afresh, and the write holds it unchanged, so printing evidence Catalog changes meanwhile is
   * never written over. A SKU whose printing only its card settles is asked about instead when the
   * seller has another printing of the card, which the write checks as it checks an answer. A SKU
   * matched again keeps what the seller answered about it, and a printing they confirmed is checked
   * and, if the card went to another meanwhile, asked about in the same way.
   */
  async function resolveAndWrite(
    row: ChannelSkuLinkRow,
    facts: TcgplayerSkuFacts,
    fence: Readonly<
      | {
          sellerSelection: readonly InventorySelectedOptionEntry[];
          markSlab: boolean;
          forgetSlab?: boolean;
          printingConfirmation?: Readonly<{ printing: string; alone: boolean }>;
        }
      | { claimGeneration: number }
    >,
  ) {
    let sellerSelection = "sellerSelection" in fence ? fence.sellerSelection : row.sellerSelection;
    const sellerMarkedSlab = row.sellerMarkedSlab || ("markSlab" in fence && fence.markSlab);
    const answered = "printingConfirmation" in fence ? fence.printingConfirmation : undefined;
    let holdsOtherPrinting = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const found = await catalogTarget(facts);
      const target = found && { ...found, holdsOtherPrinting };
      const statement = await readChannelSkuFormAssertion(deps.db, row.accountId);
      const graded = target
        ? await holdsGradedChannelSkuUnit(deps.db, { accountId: row.accountId, catalogItemId: target.catalogItemId })
        : false;
      const resolution = resolveChannelSku(
        facts,
        target,
        sellerSelection,
        {
          assertion: statement.assertion,
          assertedAt: statement.assertedAt,
          holdsGradedUnit: graded,
          sellerMarkedSlab,
        },
        row.listing.number || null,
      );
      const settled = resolution.kind === "matched" && resolution.printingSettledByCard;
      const confirmed = sellerSelection.some(
        (entry) => entry.dimensionId === channelSkuPrintingConfirmationDimensionId,
      );
      const printingConfirmation =
        answered ?? (settled || confirmed ? { printing: facts.printing, alone: false } : undefined);
      const written = await writeChannelSkuResolutionUnderAssertion(deps.db, {
        accountId: row.accountId,
        skuId: row.skuId,
        revision: row.revision,
        write: writeFor(facts, resolution, target?.catalogItemId ?? null),
        ...fence,
        sellerSelection,
        printingConfirmation,
        assertionRevision: statement.revision,
        catalogEvidence: target
          ? {
              catalogItemId: target.catalogItemId,
              languageCode: target.languageCode,
              cardVariant: target.cardVariant,
              cardNumber: target.cardNumber,
            }
          : null,
        now: now(),
      });
      if (written === "written") return resolution;
      if (written === "stale") return null;
      if (written === "another-printing" && !answered) {
        holdsOtherPrinting = true;
        sellerSelection = sellerSelection.filter(
          (entry) => entry.dimensionId !== channelSkuPrintingConfirmationDimensionId,
        );
        continue;
      }
      if (written === "another-printing" || written === "still-matching" || written === "other-stock")
        return { kind: "refused", reason: written } as const;
    }
    return null;
  }

  /**
   * Answers the question a link asks. An answer for many SKUs at once (`alone`) confirms a printing
   * only on a card that cannot have another; a single one only refuses to add a second to the card.
   */
  async function answerQuestion(
    row: ChannelSkuLinkRow | null,
    input: Readonly<{ revision: number; optionId: string }>,
    alone: boolean,
  ) {
    if (!row || row.revision !== input.revision) return { kind: "refused", reason: "changed" } as const;
    if (row.state !== "needs-you" || !row.dimensionId || !row.facts)
      return { kind: "refused", reason: "not-asked" } as const;
    if (!row.questionOptions.includes(input.optionId))
      return { kind: "refused", reason: "option-not-allowed" } as const;
    // The printing confirmation is no Catalog dimension; the resolver accepts it only for the
    // SKU's current printing.
    const confirmation = row.dimensionId === channelSkuPrintingConfirmationDimensionId;
    const item = row.catalogItemId && !confirmation ? await deps.catalogItems.getCatalogItem(row.catalogItemId) : null;
    const dimension = item?.product_schema?.dimensions.find((candidate) => candidate.dimensionId === row.dimensionId);
    if (!confirmation && !dimension?.allowedOptions.some((option) => option.optionId === input.optionId))
      return { kind: "refused", reason: "option-not-allowed" } as const;
    const selection = [
      ...row.sellerSelection.filter((entry) => entry.dimensionId !== row.dimensionId),
      { dimensionId: row.dimensionId, optionId: input.optionId },
    ];
    // Answering a form question with anything but Raw marks the SKU as a slab until the seller starts
    // it over, so changed listing evidence later asks again instead of defaulting it to raw.
    const formQuestion = row.reason === "confirm-raw-listings" || row.reason === "choose-form";
    const chosen = dimension?.allowedOptions.find((option) => option.optionId === input.optionId);
    const markSlab = formQuestion && !confirmation && chosen?.code.trim().toLowerCase() !== "raw";
    // A printing confirmed earlier counts as well: Catalog can have moved the SKU to another card since.
    const confirms = selection.some((entry) => entry.dimensionId === channelSkuPrintingConfirmationDimensionId);
    const resolution = await resolveAndWrite(row, row.facts, {
      sellerSelection: selection,
      markSlab,
      ...(confirms ? { printingConfirmation: { printing: row.facts.printing, alone } } : {}),
    });
    if (!resolution) return { kind: "refused", reason: "changed" } as const;
    if (resolution.kind === "refused") return resolution;
    return { kind: "answered", state: resolution.kind, revision: row.revision + 1 } as const;
  }

  /** Whether the SKU rests on an answer of the seller's that they can take back. */
  function canStartOver(row: ChannelSkuLinkRow): row is ChannelSkuLinkRow & { facts: TcgplayerSkuFacts } {
    return !row.ignored && row.state !== "matching" && row.facts !== null && row.sellerSelection.length > 0;
  }

  /** What the seller answered, in Catalog's words; an option Catalog no longer names is left out. */
  async function answersOf(row: ChannelSkuLinkRow & { facts: TcgplayerSkuFacts }): Promise<readonly string[]> {
    const item = row.catalogItemId ? await deps.catalogItems.getCatalogItem(row.catalogItemId) : null;
    return row.sellerSelection.flatMap(({ dimensionId, optionId }) => {
      if (dimensionId === channelSkuPrintingConfirmationDimensionId) return [row.facts.printing];
      const labels = readStoredSchema(() => {
        const dimension = item?.product_schema?.dimensions.find((one) => one.dimensionId === dimensionId);
        return sellerOptions(dimension?.allowedOptions.filter((option) => option.optionId === optionId) ?? []);
      });
      return (labels ?? []).map(({ label }) => label);
    });
  }

  async function reviewItem(row: ChannelSkuLinkRow): Promise<ChannelSkuReviewItem> {
    const item = await reviewQuestion(row);
    return canStartOver(row) ? { ...item, answers: await answersOf(row) } : item;
  }

  async function reviewQuestion(row: ChannelSkuLinkRow): Promise<ChannelSkuReviewItem> {
    const base = { skuId: row.skuId, revision: row.revision, listing: row.listing };
    if (row.ignored) return { ...base, reason: "ignored", action: { kind: "include-again" } };
    if (row.state === "matched") return { ...base, reason: "linked", action: { kind: "ignore" } };
    if (row.state === "needs-you" && row.dimensionId === channelSkuPrintingConfirmationDimensionId && row.facts) {
      // No Catalog dimension: the one option is the listing's own printing, named as TCGplayer names
      // it, and the screen words the question from the reason.
      const optionId = row.questionOptions[0];
      if (optionId && row.questionOptions.length === 1) {
        return {
          ...base,
          reason: channelSkuHeldReason(row.reason, "choose-printing"),
          action: {
            kind: "choose-option",
            dimensionId: row.dimensionId,
            dimensionName: "",
            options: [{ optionId, label: row.facts.printing }],
          },
        };
      }
      return { ...base, reason: "not-in-catalog", action: { kind: "ignore" } };
    }
    if (row.state === "needs-you" && row.catalogItemId && row.dimensionId) {
      const item = await deps.catalogItems.getCatalogItem(row.catalogItemId);
      const question = readStoredSchema(() => {
        const dimension = item?.product_schema?.dimensions.find((one) => one.dimensionId === row.dimensionId);
        if (!dimension) return null;
        // Only the options the facts still allow are offered, in Catalog order.
        const allowed = dimension.allowedOptions.filter((option) => row.questionOptions.includes(option.optionId));
        return {
          dimensionId: dimension.dimensionId,
          dimensionName: dimension.dimensionName.trim(),
          options: sellerOptions(allowed),
        };
      });
      if (question && question.dimensionName && question.options.length > 0) {
        return {
          ...base,
          reason: channelSkuHeldReason(row.reason, "choose-details"),
          action: { kind: "choose-option", ...question },
        };
      }
      return { ...base, reason: "not-in-catalog", action: { kind: "ignore" } };
    }
    if (row.readable && isUnreadChannelSku(row)) return { ...base, reason: "not-read", action: { kind: "ignore" } };
    return { ...base, reason: channelSkuHeldReason(row.reason, "not-in-catalog"), action: { kind: "ignore" } };
  }

  /**
   * A page of one review list. For the listings held on the form question, a reviewer's page is
   * also recorded in their look (`domain/review-look.ts`): the first page starts it or adds to it,
   * and a page after a listing it already showed them adds to it, so paging, Back and reading a page
   * again never cost them their progress. `look` is null when the page continues nothing (another
   * reviewer's link, or a page skipped ahead to), so they start again from the first page.
   */
  async function readReviewItems(
    input: Readonly<{
      accountId: string;
      group: "needs-you" | "awaiting-form" | "excluded" | "answered";
      cursor?: string | null;
      limit?: number;
      /** The reviewer, for the awaiting list's look; none, and no look is kept. */
      actorId?: string | null;
    }>,
  ): Promise<ChannelSkuReviewPage> {
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20), 1), MAX_PAGE);
    const after = input.cursor ?? null;
    if (after !== null && !SKU_ID.test(after)) invalid("Channel SKU review cursor is invalid.");
    // Read before the page: a statement changed in between makes the look stale, never wider.
    const statement =
      input.group === "awaiting-form" && input.actorId
        ? await readChannelSkuFormAssertion(deps.db, input.accountId)
        : null;
    const rows = await listChannelSkuLinks(deps.db, { accountId: input.accountId, group: input.group, after, limit });
    const items = await Promise.all(rows.map(reviewItem));
    const nextCursor = rows.length === limit ? rows[rows.length - 1]!.skuId : null;
    if (!statement || !input.actorId) return { items, nextCursor };
    const look = await recordChannelSkuReviewLookPage(deps.db, {
      scope: {
        accountId: input.accountId,
        actorId: input.actorId,
        assertionRevision: Math.max(statement.revision, 1),
      },
      page: { cursor: after, seen: Object.fromEntries(rows.map((row) => [row.skuId, row.revision])), nextCursor },
      lookId: randomUUID(),
      now: now(),
    });
    // Complete once the look reached the end and shows every listing now held, so a listing held
    // after the reviewer finished (or on a page they skipped) keeps "the rest are raw" from them.
    const lookComplete =
      look !== null &&
      look.nextCursor === null &&
      (await seesEveryHeldChannelSku(deps.db, { accountId: input.accountId, seen: look.seen }));
    return { items, nextCursor, look: look?.lookId ?? null, lookComplete };
  }

  return {
    /**
     * Records the SKUs a channel export listed. New SKUs and SKUs whose row evidence changed are
     * opened for matching; unchanged ones keep their link, so each is enriched once. SKUs held out
     * for their printing are matched again once Catalog can place that printing, SKUs asked about
     * it once their card settles the question, and SKUs asked about their form once the seller said
     * all are raw. SKUs in stock are read before sold-out ones; stock is
     * not evidence, so a sale never opens a SKU again.
     */
    async noteListedSkus(
      input: Readonly<{
        accountId: string;
        connectionId: string;
        listings: readonly Readonly<{ skuId: string; listing: ChannelSkuListing; inStock?: boolean }>[];
        /** The channel's admission order of the export; rows from an export older than one already noted open nothing. */
        exportSequence?: string;
      }>,
    ): Promise<Readonly<{ opened: number; superseded?: true }>> {
      if (!input.accountId || !input.connectionId) invalid("Channel SKU listing scope is required.");
      if (input.listings.length > MAX_LISTED) invalid("Too many channel SKUs in one listing.");
      if (input.exportSequence !== undefined && !EXPORT_SEQUENCE.test(input.exportSequence))
        invalid("Channel export sequence is invalid.");
      const bySku = new Map<
        string,
        { skuId: string; evidenceDigest: string; listing: ChannelSkuListing; inStock: boolean }
      >();
      for (const entry of input.listings) {
        if (!SKU_ID.test(entry.skuId)) invalid("Channel SKU id is invalid.");
        const listing = Object.fromEntries(
          listingFields.map((field) => [field, listingValue(entry.listing[field])]),
        ) as ChannelSkuListing;
        const evidenceDigest = channelSkuEvidenceDigest(listing);
        const previous = bySku.get(entry.skuId);
        // One export lists a SKU once; two different rows for it are not evidence of either.
        if (previous && previous.evidenceDigest !== evidenceDigest) invalid("A channel SKU is listed twice.");
        const inStock = entry.inStock === true || previous?.inStock === true;
        bySku.set(entry.skuId, { skuId: entry.skuId, evidenceDigest, listing, inStock });
      }
      const skus = [...bySku.values()];
      const at = now();
      let opened = 0;
      for (let index = 0; index < skus.length; index += OPEN_CHUNK) {
        const chunk = await openChannelSkuLinks(deps.db, {
          accountId: input.accountId,
          connectionId: input.connectionId,
          skus: skus.slice(index, index + OPEN_CHUNK),
          ...(input.exportSequence !== undefined ? { exportSequence: input.exportSequence } : {}),
          now: at,
        });
        // A newer export was noted meanwhile: it lists every SKU again, so stop here.
        if (chunk === null) return { opened, superseded: true };
        opened += chunk;
      }
      await reopenHeldOutChannelSkuPrintings(deps.db, { accountId: input.accountId, now: at });
      await reopenSettledChannelSkuPrintingQuestions(deps.db, { accountId: input.accountId, now: at });
      await reopenRawChannelSkuForms(deps.db, { accountId: input.accountId, now: at });
      return { opened };
    },

    /** Due matching work for the account's paired connector; the connector paces its own provider reads. */
    async claimEnrichmentWork(
      input: Readonly<{ accountId: string; limit: number; leaseSeconds: number }>,
    ): Promise<readonly ChannelSkuEnrichmentWork[]> {
      if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_CLAIM)
        invalid("Channel SKU work limit is invalid.");
      if (!Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 1 || input.leaseSeconds > 86_400)
        invalid("Channel SKU work lease is invalid.");
      const at = now();
      const rows = await claimDueChannelSkuLinks(deps.db, {
        accountId: input.accountId,
        limit: input.limit,
        leaseUntil: new Date(Date.parse(at) + input.leaseSeconds * 1000).toISOString(),
        now: at,
      });
      const products = await readTcgplayerProductIdsForSkus(
        deps.db,
        rows.map((row) => row.skuId),
      );
      return rows.map((row) => ({
        skuId: row.skuId,
        evidenceDigest: row.evidenceDigest,
        claim: row.claimGeneration,
        productLine: row.listing.productLine,
        setName: row.listing.setName,
        productId: products.get(row.skuId) ?? null,
      }));
    },

    /**
     * Due work for one TCGplayer product: the connector makes one product-detail read per claim,
     * so a claim never asks it for more provider requests than that.
     */
    async claimProductReadWork(
      input: Readonly<{ accountId: string; limit: number; leaseSeconds: number }>,
    ): Promise<readonly ChannelSkuEnrichmentWork[]> {
      if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_CLAIM)
        invalid("Channel SKU work limit is invalid.");
      if (!Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 1 || input.leaseSeconds > 86_400)
        invalid("Channel SKU work lease is invalid.");
      const at = now();
      const rows = await claimDueChannelSkuLinksForOneProduct(deps.db, {
        accountId: input.accountId,
        limit: input.limit,
        leaseUntil: new Date(Date.parse(at) + input.leaseSeconds * 1000).toISOString(),
        now: at,
      });
      const products = await readTcgplayerProductIdsForSkus(
        deps.db,
        rows.map((row) => row.skuId),
      );
      return rows.map((row) => ({
        skuId: row.skuId,
        evidenceDigest: row.evidenceDigest,
        claim: row.claimGeneration,
        productLine: row.listing.productLine,
        setName: row.listing.setName,
        productId: row.candidateProductId ?? products.get(row.skuId) ?? null,
      }));
    },

    /** Whether the account has SKUs still to be read, so its connector should be asked for read access. */
    async hasEnrichmentWork(input: Readonly<{ accountId: string }>): Promise<boolean> {
      return hasMatchingChannelSkuLinks(deps.db, input.accountId);
    },

    /** Whether the account has any channel SKU link yet. */
    async hasLinks(input: Readonly<{ accountId: string }>): Promise<boolean> {
      return hasChannelSkuLinks(deps.db, input.accountId);
    },

    /**
     * Applies connector outcomes. A result for evidence that has since changed, for a SKU that is no
     * longer matching, or for a claim that has since been handed out again is stale and changes
     * nothing; an incomplete or unreadable answer is retried with backoff instead of guessing.
     */
    async recordEnrichment(input: Readonly<{ accountId: string; results: readonly ChannelSkuEnrichmentResult[] }>) {
      const counts = { matched: 0, needsYou: 0, excluded: 0, retrying: 0, stale: 0 };
      for (const result of input.results) {
        if (
          !SKU_ID.test(result.skuId) ||
          !DIGEST.test(result.evidenceDigest) ||
          !Number.isSafeInteger(result.claim) ||
          result.claim < 1
        ) {
          counts.stale++;
          continue;
        }
        const row = await readChannelSkuLink(deps.db, { accountId: input.accountId, skuId: result.skuId });
        if (
          !row ||
          row.state !== "matching" ||
          row.evidenceDigest !== result.evidenceDigest ||
          row.claimGeneration !== result.claim
        ) {
          counts.stale++;
          continue;
        }
        const claimGeneration = result.claim;
        const outcome = result.outcome;
        const facts = outcome.kind === "observed" ? readTcgplayerSkuFacts(outcome.facts) : null;
        if (outcome.kind === "sku-absent" && row.candidateProductId !== null) {
          const refused = await refuseChannelSkuCandidate(deps.db, {
            accountId: row.accountId,
            skuId: row.skuId,
            revision: row.revision,
            claimGeneration,
            productId: row.candidateProductId,
            now: now(),
          });
          counts[refused ? "retrying" : "stale"]++;
          continue;
        }
        if (outcome.kind === "sku-absent") {
          const written = await writeChannelSkuResolution(deps.db, {
            accountId: row.accountId,
            skuId: row.skuId,
            revision: row.revision,
            write: { state: "excluded", facts: null, reason: "not-found-on-channel" },
            claimGeneration,
            now: now(),
          });
          counts[written ? "excluded" : "stale"]++;
          continue;
        }
        // Facts of another product than the one the claim read prove nothing about it: read it again.
        const otherProduct = row.candidateProductId !== null && facts?.productId !== row.candidateProductId;
        if (!facts || facts.skuId !== row.skuId || otherProduct) {
          const at = now();
          const deferred = await deferChannelSkuLink(deps.db, {
            accountId: row.accountId,
            skuId: row.skuId,
            revision: row.revision,
            claimGeneration,
            retryAt: new Date(Date.parse(at) + channelSkuRetryDelaySeconds(row.attempts) * 1000).toISOString(),
            now: at,
          });
          counts[deferred ? "retrying" : "stale"]++;
          continue;
        }
        const resolution = await resolveAndWrite(row, facts, { claimGeneration });
        if (!resolution) counts.stale++;
        else if (resolution.kind === "matched") counts.matched++;
        else if (resolution.kind === "needs-you") counts.needsYou++;
        else counts.excluded++;
      }
      return counts;
    },

    /**
     * Matches reopened SKUs again from the facts already read for them, for every account, one
     * bounded batch at a time; the count says whether there may be more. A SKU that fails is due
     * again after its lease and never keeps the rest of the batch from being matched.
     */
    async rematchKnownFacts(): Promise<number> {
      const at = now();
      const rows = await claimChannelSkuLinksWithFacts(deps.db, {
        limit: REMATCH_BATCH,
        leaseUntil: new Date(Date.parse(at) + REMATCH_LEASE_SECONDS * 1000).toISOString(),
        now: at,
      });
      const failures: unknown[] = [];
      for (const row of rows) {
        try {
          const facts = readTcgplayerSkuFacts(row.facts);
          if (facts && facts.skuId === row.skuId) {
            await resolveAndWrite(row, facts, { claimGeneration: row.claimGeneration });
          } else {
            await forgetChannelSkuFacts(deps.db, {
              accountId: row.accountId,
              skuId: row.skuId,
              revision: row.revision,
              claimGeneration: row.claimGeneration,
              now: now(),
            });
          }
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
      return rows.length;
    },

    /** The seller's one recovery action for a question: pick the option for the dimension asked about. */
    async answer(input: Readonly<{ accountId: string; skuId: string; revision: number; optionId: string }>) {
      const row = await readChannelSkuLink(deps.db, { accountId: input.accountId, skuId: input.skuId });
      return answerQuestion(row, input, false);
    },

    /**
     * The seller's one answer for the printing questions they were shown: each of these listings is
     * the card it names. Each SKU is decided and written by itself, so what was confirmed stays when a
     * later one fails, and sending the same SKUs again finds their revision moved on and changes
     * nothing. A card that has or may have another printing keeps its question (`needsLook`).
     */
    async confirmPrintings(
      input: Readonly<{ accountId: string; skus: readonly Readonly<{ skuId: string; revision: number }>[] }>,
    ) {
      const skuIds = input.skus.map(({ skuId }) => skuId);
      if (
        skuIds.length === 0 ||
        skuIds.length > MAX_PAGE ||
        new Set(skuIds).size !== skuIds.length ||
        !input.skus.every(({ skuId, revision }) => SKU_ID.test(skuId) && Number.isSafeInteger(revision) && revision > 0)
      )
        return { kind: "refused", reason: "invalid" } as const;
      const rows = new Map(
        (await readChannelSkuLinks(deps.db, { accountId: input.accountId, skuIds })).map((row) => [row.skuId, row]),
      );
      const skus: Readonly<{ skuId: string; outcome: ChannelSkuPrintingOutcome }>[] = [];
      for (const { skuId, revision } of input.skus) {
        const row = rows.get(skuId);
        const optionId = row?.questionOptions[0];
        const asked = row?.dimensionId === channelSkuPrintingConfirmationDimensionId && !row.ignored && optionId;
        const answer = asked ? await answerQuestion(row, { revision, optionId }, true) : null;
        // One that Catalog can no longer place is held out now: its question is gone, not answered.
        const outcome =
          answer?.kind === "answered" && answer.state !== "excluded"
            ? "confirmed"
            : answer?.kind !== "refused" || answer.reason === "not-asked" || answer.reason === "option-not-allowed"
              ? "changed"
              : answer.reason;
        skus.push({ skuId, outcome });
      }
      const confirmed = skus.filter(({ outcome }) => outcome === "confirmed").length;
      const changed = skus.filter(({ outcome }) => outcome === "changed").length;
      return { kind: "confirmed", confirmed, changed, needsLook: skus.length - confirmed - changed, skus } as const;
    },

    async setIgnored(input: Readonly<{ accountId: string; skuId: string; revision: number; ignored: boolean }>) {
      const revision = await setChannelSkuLinkIgnored(deps.db, { ...input, now: now() });
      return revision !== null
        ? ({ kind: "saved", ignored: input.ignored, revision } as const)
        : ({ kind: "refused", reason: "changed" } as const);
    },

    /**
     * Takes back everything the seller answered about one SKU, a slab mark included, and decides it
     * afresh from its facts, their account-level statement and the card as they are now. A matched
     * SKU is decided again the same way; stock already added to its Product stays as it is.
     */
    async startOver(input: Readonly<{ accountId: string; skuId: string; revision: number }>) {
      const row = await readChannelSkuLink(deps.db, { accountId: input.accountId, skuId: input.skuId });
      if (!row || row.revision !== input.revision) return { kind: "refused", reason: "changed" } as const;
      if (!canStartOver(row)) return { kind: "refused", reason: "not-asked" } as const;
      const resolution = await resolveAndWrite({ ...row, sellerMarkedSlab: false }, row.facts, {
        sellerSelection: [],
        markSlab: false,
        forgetSlab: true,
      });
      if (!resolution) return { kind: "refused", reason: "changed" } as const;
      if (resolution.kind === "refused") return resolution;
      return { kind: "answered", state: resolution.kind, revision: row.revision + 1 } as const;
    },

    /** Summary first: one status, four counts and the first questions; everything else on demand. */
    async readReview(input: Readonly<{ accountId: string }>): Promise<ChannelSkuReview> {
      const counts = await countChannelSkuLinks(deps.db, input.accountId);
      const statement = await readChannelSkuFormAssertion(deps.db, input.accountId);
      const total = counts.matched + counts.needsYou + counts.awaitingForm + counts.excluded + counts.matching;
      const status: ChannelSkuReviewStatus =
        total === 0
          ? "nothing-yet"
          : counts.needsYou + counts.awaitingForm > 0
            ? "needs-you"
            : counts.matching > 0
              ? "matching"
              : counts.matched === 0
                ? "none-linked"
                : "all-set";
      const needsYou =
        counts.needsYou > 0
          ? await readReviewItems({ accountId: input.accountId, group: "needs-you", limit: 20 })
          : { items: [], nextCursor: null };
      return {
        status,
        counts,
        form: {
          assertion: statement.assertion,
          assertedAt: statement.assertedAt,
          revision: statement.revision,
          awaiting: counts.awaitingForm,
        },
        needsYou,
      };
    },

    readReviewItems,

    /**
     * The seller's account-level answer about form, or null to revoke it. `all-raw` is the
     * default action; `some-graded` keeps SKUs held while the seller marks slabs one by one from
     * the awaiting list; `raw-except-marked` then confirms the rest are raw, but only what the
     * reviewer's complete `look` at the awaiting list showed them (others are asked about by
     * themselves); without such a look it is refused as `unseen`.
     */
    async setFormAssertion(
      input: Readonly<{
        accountId: string;
        actorId: string;
        assertion: string | null;
        revision: number;
        look?: string | null;
      }>,
    ) {
      if (input.assertion !== null && !formAssertions.has(input.assertion))
        return { kind: "refused", reason: "invalid" } as const;
      if (!Number.isSafeInteger(input.revision) || input.revision < 0)
        return { kind: "refused", reason: "invalid" } as const;
      // A look id that is not one names no look: "the rest are raw" is then refused as unseen.
      const lookId = input.look && LOOK_ID.test(input.look) ? input.look : null;
      if (!input.actorId) invalid("A seller is required to answer for their listings.");
      const result = await setChannelSkuFormAssertion(deps.db, {
        accountId: input.accountId,
        assertion: input.assertion as ChannelSkuFormAssertion | null,
        expectedRevision: input.revision,
        actorId: input.actorId,
        lookId,
        now: now(),
      });
      return result;
    },

    /** What each settled SKU is, for managing its listing; one still open is left out. */
    readDecidedProducts: (input: Readonly<{ accountId: string; skuIds: readonly string[] }>) =>
      readDecidedChannelSkuProducts(deps.db, input),

    /** Managed supply reads only matched, un-ignored links; every other SKU is held out. */
    async readMatchedProducts(input: Readonly<{ accountId: string; skuIds: readonly string[] }>) {
      const rows = await readMatchedChannelSkuLinks(deps.db, input);
      return rows.map((row) => ({
        skuId: row.skuId,
        catalogItemId: row.catalogItemId!,
        productId: row.productId!,
        selectedOptions: row.selectedOptions,
      }));
    },

    /** What TCGplayer calls the seller's products, from the SKUs already matched to them. */
    readMatchedNames: (input: Parameters<typeof readMatchedChannelSkuNames>[1]) =>
      readMatchedChannelSkuNames(deps.db, input),

    /** The seller's own matched SKUs of each product, for reading what their export says about them. */
    readMatchedProductSkus: (input: Parameters<typeof readMatchedProductSkus>[1]) =>
      readMatchedProductSkus(deps.db, input),

    /** What each of the seller's matched SKUs is, for picking a sold one. */
    readLabels: (input: Parameters<typeof readChannelSkuLabels>[1]) => readChannelSkuLabels(deps.db, input),
  };
}

export type InventoryChannelSkuLinkServices = ReturnType<typeof createInventoryChannelSkuLinkRuntime>;
