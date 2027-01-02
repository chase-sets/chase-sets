import { attemptTargetId, MarketplaceListingRequestError } from "./listing-request-error";
import { createHash } from "node:crypto";
import { getCookie } from "hono/cookie";
import { AUTH_SESSION_COOKIE_NAME, currentAuthSessionIdOf, isGuestOwnerId } from "@chase-sets/auth-context";
import {
  acceptSellerTargetPriceSchema,
  activateListingForChannelSchema,
  readAcceptedListingTargetPricesSchema,
} from "./target-validation";
import { ListingRequestConflictError, ListingRequestIndeterminateError } from "./listing-request";
import { ListingTargetCommandError } from "./target-contracts";
import { z, ZodError } from "zod";
import { listingRecoveryPreparationSchema, listingRecoveryReferenceSchema } from "../ui/contracts";
import { listingRecoveryResult } from "./listing-recovery";
import { MarketplaceListingDomainError } from "../domain/listing-error";
import type { ListingPhotoView } from "../domain/photo-views";
import { MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE, toMarketplaceItemListingRow } from "../read-model/queries";
import {
  authoredTextListingErrors,
  listingAttemptErrors,
  listingChangeErrors,
  listingErrorResponse,
} from "./listing-errors";
import { parsePage } from "./page-query";
import { readJsonFields } from "../../../support/request-support/json-body";
import { ListingPhotosBusyError } from "./listing-photo-line";
import { MarketplaceAttemptError } from "../../mutation-recovery/api/attempt";
import { marketplaceReceiptResponse } from "../../mutation-recovery/api/receipt";
import {
  marketplaceAttemptIdSchema,
  marketplaceRecoveryTargetSchema,
  recoveryHashSchema,
} from "../../mutation-recovery/domain/contracts";
import { t } from "@chase-sets/localization";
import {
  createPolicyBackedRateLimiter,
  rateLimitExceededJsonResponse,
  type RateLimitRuleResolver,
} from "@chase-sets/http/rate-limit";
import { parseOptionalTypedIdBoundary, parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { Hono } from "hono";
import { parseListingId, parseStrictTypedUlid, type AccountId, type ListingId } from "@chase-sets/primitives/typed-ids";
import type { MarketplaceApiEnv } from "../../../api";
import { MAX_ORDER_CAPACITY } from "../domain/seller-order-capacity";
import {
  MARKETPLACE_LISTING_BATCH_MAX_TARGETS,
  type MarketplaceBulkListingPriceUpdateInput,
  type MarketplaceListingPhotoUpload,
  type MarketplaceListingServices,
} from "./runtime";
import {
  parseAcquisitionCostSnapshot,
  parseGradedCardSnapshot,
  parseShipFromAddressSnapshot,
} from "./listing-snapshot-parsers";

const ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_MAX = 30;
const ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_SURFACE = "marketplace.anonymous-listing-draft.capture";
const PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_MAX = 120;
const PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_SURFACE = "marketplace.public-standard-terms-preview";
const LISTING_PHOTO_JPEG_RATE_LIMIT_SURFACE = "marketplace.listing-photo.jpeg-download.account";

function requireListingAccess(
  c: {
    get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"];
  },
  permission: "listings.view" | "listings.manage",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("marketplace.features.listings.api.route.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  if (!actor.permissions.includes(permission)) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authorization_forbidden", message: t("marketplace.features.listings.api.route.forbidden") },
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

function requireAnonymousListingDraftOwnerId(c: { req: { header(name: string): string | undefined } }) {
  const ownerId = c.req.header("x-marketplace-anonymous-listing-draft-id")?.trim() ?? "";
  return isGuestOwnerId(ownerId) ? ownerId : null;
}

/**
 * The Listing attempt a browser, API or MCP command must carry: from the body, or from the
 * `Idempotency-Key` / `Chase-Sets-Request-Hash` headers on bodiless commands. Engine `repricing:` keys
 * are internal and never accepted over HTTP.
 */
function listingAttemptInput(
  c: Readonly<{ req: Readonly<{ header: (name: string) => string | undefined }> }>,
  body: Record<string, unknown> = {},
): Readonly<{ idempotencyKey: string; requestHash?: string }> {
  const idempotencyKey = body.idempotencyKey ?? c.req.header("Idempotency-Key");
  const requestHash = body.requestHash ?? c.req.header("Chase-Sets-Request-Hash") ?? undefined;
  if (!marketplaceAttemptIdSchema.safeParse(idempotencyKey).success)
    throw new MarketplaceAttemptError("invalid_attempt", "A valid Listing attempt identity is required.");
  if (requestHash !== undefined && !recoveryHashSchema.safeParse(requestHash).success)
    throw new MarketplaceAttemptError("invalid_attempt", "The Listing request hash is malformed.");
  return {
    idempotencyKey: idempotencyKey as string,
    ...(requestHash === undefined ? {} : { requestHash: requestHash as string }),
  };
}

function assertClosedObject(value: Record<string, unknown>, allowedKeys: readonly string[], label: string) {
  const unknownKey = Object.keys(value).find((key) => !allowedKeys.includes(key));
  if (unknownKey) {
    throw new MarketplaceListingRequestError("unknown-field", `${label} contains unknown field '${unknownKey}'.`);
  }
}

function assertClosedPurchaseLimits(body: Record<string, unknown>) {
  if (body.purchaseLimits && typeof body.purchaseLimits === "object" && !Array.isArray(body.purchaseLimits)) {
    assertClosedObject(
      body.purchaseLimits as Record<string, unknown>,
      ["maxUnitsPerOrder", "maxUnitsPerDay", "maxUnitsPerCustomerAccount"],
      "Listing purchase limits",
    );
  }
}

function assertPriceCurrencyInput(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z]{3}$/.test(value.trim())) {
    throw new MarketplaceListingRequestError(
      "price-currency-invalid",
      "Price currency code must be a three-letter ISO-4217 code.",
    );
  }
}

function rateLimitedResponse(message: string, retryAfterSeconds: number) {
  return {
    body: {
      error: {
        code: "anonymous_request_rate_limited",
        message,
      },
    },
    headers: { "Retry-After": String(retryAfterSeconds) },
  };
}

const momentSchema = z.iso.datetime({ offset: true });

/** The moment a caller names, or none. Anything else would compare as no time at all. */
function parseMoment(value: string | undefined) {
  if (value && !momentSchema.safeParse(value).success)
    throw new MarketplaceListingRequestError("query-invalid", "The time must have a date, a time and a time zone.");
  return value || undefined;
}

function parseLimitValue(value: unknown) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function parsePurchaseLimits(body: Record<string, unknown>) {
  const source =
    body.purchaseLimits && typeof body.purchaseLimits === "object"
      ? (body.purchaseLimits as Record<string, unknown>)
      : body;

  return {
    maxUnitsPerOrder: parseLimitValue(source.maxUnitsPerOrder ?? source.max_units_per_order),
    maxUnitsPerDay: parseLimitValue(source.maxUnitsPerDay ?? source.max_units_per_day),
    maxUnitsPerCustomerAccount: parseLimitValue(
      source.maxUnitsPerCustomerAccount ?? source.max_units_per_customer_account,
    ),
  };
}

function parseOptionalString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseSelectedOptions(value: unknown) {
  if (Array.isArray(value)) {
    for (const option of value) {
      if (option && typeof option === "object" && !Array.isArray(option)) {
        assertClosedObject(option as Record<string, unknown>, ["dimensionId", "optionId"], "Selected option");
      }
    }
  }

  return Array.isArray(value)
    ? value
        .map((entry) =>
          entry && typeof entry === "object"
            ? {
                dimensionId: String((entry as Record<string, unknown>).dimensionId ?? ""),
                optionId: String((entry as Record<string, unknown>).optionId ?? ""),
              }
            : null,
        )
        .filter((entry): entry is { dimensionId: string; optionId: string } =>
          Boolean(entry?.dimensionId && entry.optionId),
        )
    : [];
}

function parseListingGradedCardSnapshot(value: unknown) {
  try {
    return parseGradedCardSnapshot(value);
  } catch {
    throw new MarketplaceListingRequestError("inventory-snapshot-invalid", "Graded card snapshot is invalid.");
  }
}

function parseListingRequestId<Id extends string>(value: string, parse: (value: string) => Id): Id {
  try {
    return parse(value);
  } catch {
    throw new MarketplaceListingRequestError("id-invalid", "Listing or photo ID is invalid.");
  }
}

/** The id in a command's address. A Listing's attempt and history cannot be kept under any other text. */
function commandAddressId(c: Readonly<{ req: Readonly<{ param: (name: "id") => string }> }>): string {
  const id = marketplaceRecoveryTargetSchema.shape.id.safeParse(c.req.param("id"));
  if (!id.success) throw new MarketplaceListingRequestError("id-invalid", "The ID in the address is invalid.");
  return id.data;
}

/** The Listing a price is checked for, or none. */
function previewedListingId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const id = marketplaceRecoveryTargetSchema.shape.id.safeParse(value);
  if (!id.success) throw new MarketplaceListingRequestError("id-invalid", "The listing ID is invalid.");
  return id.data;
}

/** The id a caller names a new Listing by. One outside the shared shape could never be taken off sale by staff. */
function parseListingIdOverride(value: unknown): ListingId | undefined {
  const listingId = parseOptionalTypedIdBoundary(value, "lst", "listingIdOverride");
  return listingId === undefined ? undefined : parseListingRequestId(listingId, parseListingId);
}

function parseSnapshotTypedId<Prefix extends string>(value: unknown, prefix: Prefix, fieldName: string) {
  try {
    return parseTypedIdBoundary(value, prefix, fieldName);
  } catch {
    throw new MarketplaceListingRequestError(
      "inventory-snapshot-invalid",
      `Inventory snapshot ${fieldName} is invalid.`,
    );
  }
}

/** A Product id is its Catalog Item id, `::`, then the selection, so it must name the snapshot's own Catalog Item. */
function parseSnapshotProductId(value: unknown, catalogItemId: string) {
  if (typeof value !== "string" || !value.startsWith(`${catalogItemId}::`)) {
    throw new MarketplaceListingRequestError("inventory-snapshot-invalid", "Inventory snapshot productId is invalid.");
  }
  return value;
}

/** A whole number of zero or more, sent as a number or as digits. */
function parseSnapshotQuantity(value: unknown, fieldName: string) {
  const quantity =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new MarketplaceListingRequestError(
      "inventory-snapshot-invalid",
      `Inventory snapshot ${fieldName} is invalid.`,
    );
  }
  return quantity;
}

function parseInventorySnapshot(body: Record<string, unknown>) {
  const snapshot =
    typeof body.inventorySnapshot === "string" ? parseJsonObject(body.inventorySnapshot) : body.inventorySnapshot;
  if (!snapshot || typeof snapshot !== "object") {
    return null;
  }

  const source = snapshot as Record<string, unknown>;
  assertClosedObject(
    source,
    [
      "inventoryItemId",
      "catalogItemId",
      "productId",
      "selectedOptions",
      "gradedCard",
      "storageLocationId",
      "storageLocationName",
      "shipFromCode",
      "shipFromAddress",
      "totalQuantity",
      "availableQuantity",
      "acquisitionCostAmount",
      "acquisitionCostCurrencyCode",
    ],
    "Inventory snapshot",
  );
  if (source.gradedCard && typeof source.gradedCard === "object" && !Array.isArray(source.gradedCard)) {
    const gradedCard = source.gradedCard as Record<string, unknown>;
    assertClosedObject(
      gradedCard,
      ["gradingCompany", "grade", "certificationNumber", "population", "conditionDescriptors"],
      "Graded card snapshot",
    );
    if (gradedCard.population && typeof gradedCard.population === "object" && !Array.isArray(gradedCard.population)) {
      assertClosedObject(
        gradedCard.population as Record<string, unknown>,
        ["populationAtGrade", "populationHigher", "source", "asOf"],
        "Graded card population snapshot",
      );
    }
  }
  const shipFromAddress = parseShipFromAddressSnapshot(source.shipFromAddress);

  if (!shipFromAddress) {
    return null;
  }

  const catalogItemId = parseSnapshotTypedId(source.catalogItemId, "cat", "catalogItemId");
  const totalQuantity = parseSnapshotQuantity(source.totalQuantity ?? 0, "totalQuantity");

  return {
    inventoryItemId: attemptTargetId(parseSnapshotTypedId(source.inventoryItemId, "inv", "inventoryItemId")),
    catalogItemId,
    productId: parseSnapshotProductId(source.productId, catalogItemId),
    selectedOptions: parseSelectedOptions(source.selectedOptions),
    gradedCard: parseListingGradedCardSnapshot(source.gradedCard),
    storageLocationId: parseSnapshotTypedId(source.storageLocationId, "loc", "storageLocationId"),
    storageLocationName: String(source.storageLocationName ?? ""),
    shipFromCode: String(source.shipFromCode ?? ""),
    shipFromAddress,
    totalQuantity,
    ...(source.availableQuantity === undefined || source.availableQuantity === null
      ? {}
      : { availableQuantity: parseSnapshotQuantity(source.availableQuantity, "availableQuantity") }),
    ...parseAcquisitionCostSnapshot(source.acquisitionCostAmount, source.acquisitionCostCurrencyCode),
  };
}

/** Left out or blank, a new Listing offers everything in stock. */
function parseNewListingQuantity(value: unknown): number | null {
  return value === undefined || value === null || value === "" ? null : Number(value);
}

function parseAnonymousListingDraftBody(body: Record<string, unknown>) {
  assertClosedObject(
    body,
    [
      "sourcePath",
      "source_path",
      "catalogItemId",
      "catalog_item_id",
      "productId",
      "product_id",
      "selectedOptions",
      "selected_options",
      "productSummary",
      "product_summary",
      "priceAmount",
      "price_amount",
      "priceCurrencyCode",
      "price_currency_code",
      "quantityCap",
      "quantity_cap",
      "purchaseLimits",
      "maxUnitsPerOrder",
      "max_units_per_order",
      "maxUnitsPerDay",
      "max_units_per_day",
      "maxUnitsPerCustomerAccount",
      "max_units_per_customer_account",
    ],
    "Anonymous listing draft",
  );
  assertClosedPurchaseLimits(body);
  assertPriceCurrencyInput(body.priceCurrencyCode ?? body.price_currency_code);
  const productSummary = body.productSummary ?? body.product_summary;

  return {
    sourcePath: String(body.sourcePath ?? body.source_path ?? ""),
    catalogItemId: String(body.catalogItemId ?? body.catalog_item_id ?? ""),
    productId: String(body.productId ?? body.product_id ?? ""),
    selectedOptions: parseSelectedOptions(body.selectedOptions ?? body.selected_options),
    productSummary: productSummary === null || productSummary === undefined ? null : String(productSummary),
    priceAmount: String(body.priceAmount ?? body.price_amount ?? ""),
    priceCurrencyCode: String(body.priceCurrencyCode ?? body.price_currency_code ?? ""),
    quantityCap: Number(body.quantityCap ?? body.quantity_cap ?? 0),
    purchaseLimits: parsePurchaseLimits(body),
  };
}

/**
 * One batch id plus one target attempt per Listing: every target's attempt is the batch id bound
 * to that Listing, so a retried batch replays succeeded targets and only runs targets it never recorded.
 */
function parseBulkListingPriceUpdates(
  body: Record<string, unknown>,
  headerBatchId?: string,
): Readonly<{ batchId: string; updates: MarketplaceBulkListingPriceUpdateInput[] }> {
  assertClosedObject(body, ["batchId", "updates"], "Bulk listing price update request");
  const batchId = body.batchId ?? headerBatchId;
  if (!marketplaceAttemptIdSchema.safeParse(batchId).success)
    throw new MarketplaceAttemptError("invalid_attempt", "A valid bulk batch id is required.");
  const rawUpdates = Array.isArray(body.updates) ? body.updates : [];

  return {
    batchId: batchId as string,
    updates: rawUpdates.flatMap((entry): MarketplaceBulkListingPriceUpdateInput[] => {
      if (!entry || typeof entry !== "object") {
        return [];
      }
      const record = entry as Record<string, unknown>;
      assertClosedObject(
        record,
        [
          "listingId",
          "listing_id",
          "priceAmount",
          "price_amount",
          "priceCurrencyCode",
          "price_currency_code",
          "feeQuoteFingerprint",
          "fee_quote_fingerprint",
          "idempotencyKey",
          "requestHash",
        ],
        "Bulk listing price update",
      );
      if (record.requestHash !== undefined && !recoveryHashSchema.safeParse(record.requestHash).success)
        throw new MarketplaceAttemptError("invalid_attempt", "The Listing request hash is malformed.");
      if (record.idempotencyKey !== undefined && !marketplaceAttemptIdSchema.safeParse(record.idempotencyKey).success)
        throw new MarketplaceAttemptError("invalid_attempt", "A bulk target attempt is malformed.");
      const listingId = String(record.listingId ?? record.listing_id ?? "").trim();
      const priceAmount = String(record.priceAmount ?? record.price_amount ?? "");
      const priceCurrencyCode = String(record.priceCurrencyCode ?? record.price_currency_code ?? "");
      const rawFingerprint = record.feeQuoteFingerprint ?? record.fee_quote_fingerprint;

      if (!listingId) {
        return [];
      }
      assertPriceCurrencyInput(priceCurrencyCode);

      return [
        {
          listingId,
          priceAmount,
          priceCurrencyCode,
          feeQuoteFingerprint: typeof rawFingerprint === "string" ? rawFingerprint : null,
          // A caller-owned target attempt (e.g. one per Pricing recommendation) refines the batch id.
          idempotencyKey: typeof record.idempotencyKey === "string" ? record.idempotencyKey : (batchId as string),
          ...(typeof record.requestHash === "string" ? { requestHash: record.requestHash } : {}),
        },
      ];
    }),
  };
}

/** A bulk pause or withdraw: one batch id whose target attempts are that id bound to each Listing. */
function parseListingLifecycleBatch(
  body: Record<string, unknown>,
  headerBatchId?: string,
): Readonly<{ batchId: string; family: "listing.pause" | "listing.withdraw"; listingIds: string[] }> {
  assertClosedObject(body, ["batchId", "family", "listingIds"], "Listing batch request");
  const batchId = body.batchId ?? headerBatchId;
  if (!marketplaceAttemptIdSchema.safeParse(batchId).success)
    throw new MarketplaceAttemptError("invalid_attempt", "A valid bulk batch id is required.");
  const family = body.family;
  if (family !== "listing.pause" && family !== "listing.withdraw")
    throw new MarketplaceListingRequestError(
      "unknown-field",
      "Listing batch family must be listing.pause or listing.withdraw.",
    );
  const listingIds = Array.isArray(body.listingIds) ? body.listingIds : [];
  if (
    listingIds.length < 1 ||
    listingIds.length > MARKETPLACE_LISTING_BATCH_MAX_TARGETS ||
    !listingIds.every((listingId) => typeof listingId === "string" && listingId.trim().length > 0)
  )
    throw new MarketplaceListingRequestError("id-invalid", "Listing batch targets are invalid.");
  return {
    batchId: batchId as string,
    family,
    listingIds: [...new Set((listingIds as string[]).map((listingId) => attemptTargetId(listingId.trim())))],
  };
}

function parseJsonObject(value: string): unknown {
  const normalized = value.trim();
  if (!normalized) {
    return null;
  }

  try {
    return JSON.parse(normalized) as unknown;
  } catch {
    return null;
  }
}

function parseSellerListingAvailabilityReason(value: unknown) {
  const normalized = typeof value === "string" ? value.trim() : "";

  if (!normalized) {
    return null;
  }

  if (normalized === "travel" || normalized === "audit" || normalized === "operations" || normalized === "other") {
    return normalized;
  }

  throw new MarketplaceListingRequestError(
    "availability-reason-invalid",
    "Seller listing availability reason is invalid.",
  );
}

function parseAwayScope(value: unknown) {
  if (value === undefined || value === "listings") return undefined;
  if (value === "offers" || value === "both") return value;
  throw new MarketplaceListingDomainError("command-rejected", "Choose what Away covers.");
}

// Away Window scheduling requires a reason -- unlike a manual disable,
// where a reason is optional.
function parseRequiredSellerListingAvailabilityReason(value: unknown) {
  const reason = parseSellerListingAvailabilityReason(value);
  if (reason === null) {
    throw new MarketplaceListingRequestError("away-window-reason-required", "Away window reason is required.");
  }

  return reason;
}

function parseAwayWindowInstant(value: unknown) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    throw new MarketplaceListingRequestError("away-window-instant-required", "Away window instant is required.");
  }

  return normalized;
}

function parseAwayWindowEndInstant(value: unknown) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized ? normalized : null;
}

function parseAvailableAgainOn(value: unknown) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized ? normalized : null;
}

// The instant is captured client-side (seller-local start-of-day for the
// chosen date); the API accepts it verbatim and never guesses a timezone
// server-side.
function parseAvailableAgainAt(value: unknown) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized ? normalized : null;
}

function parseMaxOpenOrders(value: unknown) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > MAX_ORDER_CAPACITY) {
    throw new MarketplaceListingRequestError(
      "order-capacity-invalid",
      `Order capacity must be a whole number from 1 to ${MAX_ORDER_CAPACITY}.`,
    );
  }
  return numeric;
}

function isMultipartRequest(c: { req: { header(name: string): string | undefined } }) {
  return (c.req.header("content-type") ?? "").includes("multipart/form-data");
}

async function fileToPhotoUpload(file: File, altText?: string | null): Promise<MarketplaceListingPhotoUpload | null> {
  if (file.size <= 0) {
    return null;
  }

  return {
    body: new Uint8Array(await file.arrayBuffer()),
    contentType: file.type,
    originalFilename: file.name.trim() || null,
    altText: altText?.trim() || null,
  };
}

async function parseListingPhotoUploads(formData: FormData) {
  const files = formData.getAll("evidence").filter((entry): entry is File => entry instanceof File);
  const altTexts = formData.getAll("listingPhotoAltText").map((entry) => String(entry ?? ""));
  const uploads: MarketplaceListingPhotoUpload[] = [];

  for (const [index, file] of files.entries()) {
    const upload = await fileToPhotoUpload(file, altTexts[index]);
    if (upload) {
      uploads.push(upload);
    }
  }

  return uploads;
}

function formValue(formData: FormData, key: string) {
  return String(formData.get(key) ?? "");
}

function orderedPhotoIds(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0) : [];
}

/** Which view each photo shows, or a refusal when an entry doesn't say. */
function photoViews(value: unknown): ListingPhotoView[] {
  const entries: unknown[] = Array.isArray(value) && value.length <= 200 ? value : [];
  const views = entries.flatMap((entry) => {
    const fields = (entry ?? {}) as Readonly<Record<string, unknown>>;
    const photoId = parseOptionalString(fields.photoId);
    const slotId = parseOptionalString(fields.slotId);
    return photoId && slotId ? [{ photoId, slotId, viewKind: parseOptionalString(fields.viewKind) }] : [];
  });
  if (views.length === 0 || views.length !== entries.length)
    throw new MarketplaceListingDomainError("command-rejected", "Say for each photo what it shows.");
  return views;
}

export function createAccountListingRoutes(
  services: MarketplaceListingServices,
  resolveRateLimitRule?: RateLimitRuleResolver,
) {
  const app = new Hono<MarketplaceApiEnv>();
  app.get("/listings/target-prices", async (c) => {
    const access = requireListingAccess(c, "listings.view");
    if (access.response) return access.response;
    try {
      const query = c.req.query("targets") ?? "[]";
      if (query.length > 512000) return c.json({ error: { code: "invalid_input" } }, 400);
      const input = readAcceptedListingTargetPricesSchema.parse({
        accountId: access.actor.accountId,
        targets: JSON.parse(query),
      });
      const items = await services.readAcceptedListingTargetPrices(input);
      return c.json({ items, count: items.length, complete: true });
    } catch (error) {
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: { code: "invalid_input" } }, 400);
      return c.json({ error: { code: "target_read_refused" } }, 409);
    }
  });
  app.post("/listings/:id/target-price", async (c) => {
    const access = requireListingAccess(c, "listings.manage");
    if (access.response) return access.response;
    const context = c.get("context");
    const sessionId = currentAuthSessionIdOf(access.actor);
    const token = getCookie(c, AUTH_SESSION_COOKIE_NAME);
    if (!context || !sessionId || !token) return c.json({ error: { code: "authentication_required" } }, 401);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const input = acceptSellerTargetPriceSchema.parse({
        ...body,
        accountId: access.actor.accountId,
        listingId: c.req.param("id"),
      });
      const result = await services.acceptListingTargetPrice(input, context, {
        userId: access.actor.userId,
        membershipId: access.actor.membershipId,
        sessionId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: { code: "invalid_input" } }, 400);
      if (error instanceof ListingRequestConflictError) return c.json({ error: { code: "request_conflict" } }, 409);
      if (error instanceof ListingRequestIndeterminateError)
        return c.json({ error: { code: "request_indeterminate" } }, 503);
      if (error instanceof ListingTargetCommandError) return c.json({ error: { code: error.code } }, 404);
      return c.json({ error: { code: "target_acceptance_refused" } }, 409);
    }
  });
  app.post("/listings/:id/activate-channel", async (c) => {
    const access = requireListingAccess(c, "listings.manage");
    if (access.response) return access.response;
    const context = c.get("context");
    const sessionId = currentAuthSessionIdOf(access.actor);
    const token = getCookie(c, AUTH_SESSION_COOKIE_NAME);
    if (!context || !sessionId || !token) return c.json({ error: { code: "authentication_required" } }, 401);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      const input = activateListingForChannelSchema.parse({
        ...body,
        accountId: access.actor.accountId,
        listingId: c.req.param("id"),
      });
      const result = await services.activateListingForChannel(input, context, {
        userId: access.actor.userId,
        membershipId: access.actor.membershipId,
        sessionId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: { code: "invalid_input" } }, 400);
      if (error instanceof ListingRequestConflictError) return c.json({ error: { code: "request_conflict" } }, 409);
      if (error instanceof ListingRequestIndeterminateError)
        return c.json({ error: { code: "request_indeterminate" } }, 503);
      if (error instanceof ListingTargetCommandError) return c.json({ error: { code: error.code } }, 404);
      return c.json({ error: { code: "channel_activation_refused" } }, 409);
    }
  });
  const jpegRateLimiter = createPolicyBackedRateLimiter(
    LISTING_PHOTO_JPEG_RATE_LIMIT_SURFACE,
    { max: 30, windowMs: 600_000 },
    resolveRateLimitRule ?? (async (_surface, defaults) => defaults),
  );

  app.get("/listings/:id/photos/:photoId/jpeg", async (c) => {
    const access = requireListingAccess(c, "listings.view");
    if (access.response) return access.response;
    let listingId: ListingId;
    let photoId: string;
    try {
      listingId = parseListingRequestId(c.req.param("id"), parseListingId);
      photoId = parseListingRequestId(c.req.param("photoId"), (id) => parseStrictTypedUlid(id, "lpho"));
    } catch (error) {
      return listingErrorResponse(error, ["id-invalid"]);
    }
    const rateLimit = await jpegRateLimiter.check(access.actor.accountId);
    if (rateLimit.limited) return rateLimitExceededJsonResponse(LISTING_PHOTO_JPEG_RATE_LIMIT_SURFACE, rateLimit);
    let jpeg: Awaited<ReturnType<typeof services.getListingPhotoJpeg>>;
    try {
      jpeg = await services.getListingPhotoJpeg({ accountId: access.actor.accountId, listingId, photoId });
    } catch (error) {
      if (error instanceof ListingPhotosBusyError) return listingErrorResponse(error, ["photos-busy"]);
      throw error;
    }
    if (!jpeg) {
      return c.json(
        { error: { code: "not_found", message: t("marketplace.features.listings.api.route.listing.not.found") } },
        404,
      );
    }
    return new Response(new Uint8Array(jpeg.body), {
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(jpeg.body.byteLength),
        ETag: jpeg.etag,
        "Cache-Control": "private, max-age=0, must-revalidate",
      },
    });
  });

  app.get("/listings", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      const { limit, offset } = parsePage(c, 50);
      const status = c.req.query("status")?.trim();
      const search = c.req.query("search")?.trim();
      const [result, statusCounts] = await Promise.all([
        services.listSellerListings({
          accountId: access.actor.accountId,
          limit,
          offset,
          status: status && status !== "all" ? status : undefined,
          search: search ? search : undefined,
        }),
        services.getSellerListingStatusCounts(access.actor.accountId),
      ]);

      return c.json({
        items: result.items,
        total: result.total,
        count: result.items.length,
        limit,
        offset,
        statusCounts,
      });
    } catch (error) {
      return listingErrorResponse(error, ["query-invalid"]);
    }
  });

  app.get("/listing-inventory", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      const { limit, offset } = parsePage(c, 50);
      const catalogItemId = c.req.query("catalogItemId");
      const inventoryItemId = c.req.query("inventoryItemId")?.trim();
      if (inventoryItemId) {
        const item = await services.getInventoryItemSupply(inventoryItemId, access.actor.accountId);
        const items = item && item.available_quantity > 0 ? [item] : [];
        return c.json({
          items,
          total: items.length,
          count: items.length,
        });
      }

      const result = await services.listSellerInventoryItemSupply({
        accountId: access.actor.accountId,
        catalogItemId: catalogItemId && catalogItemId.trim() ? catalogItemId : undefined,
        limit,
        offset,
      });

      return c.json({
        items: result.items,
        total: result.total,
        count: result.items.length,
      });
    } catch (error) {
      return listingErrorResponse(error, ["query-invalid"]);
    }
  });

  app.get("/supply-locations/exists", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      const name = String(c.req.query("name") ?? "").trim();
      const exists = name
        ? await services.hasSellerSupplyLocationNamed({
            accountId: access.actor.accountId,
            name,
          })
        : false;

      return c.json({ exists });
    } catch (error) {
      return listingErrorResponse(error, []);
    }
  });

  app.get("/listing-availability", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      return c.json(await services.getSellerListingAvailability(access.actor.accountId));
    } catch (error) {
      return listingErrorResponse(error, []);
    }
  });

  app.post("/listing-availability/disable", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      const result = await services.disableSellerListingAvailability(
        {
          accountId: access.actor.accountId,
          reasonCategory: parseSellerListingAvailabilityReason(body.reasonCategory),
          availableAgainOn: parseAvailableAgainOn(body.availableAgainOn),
          availableAgainAt: parseAvailableAgainAt(body.availableAgainAt),
          scope: parseAwayScope(body.scope),
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(c.json(result), result);
    } catch (error) {
      return listingErrorResponse(error, ["availability-reason-invalid", "command-rejected", ...listingChangeErrors]);
    }
  });

  app.post("/listing-availability/enable", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const result = await services.enableSellerListingAvailability(
        { accountId: access.actor.accountId, ...listingAttemptInput(c, await readJsonFields(c)) },
        context,
      );

      return marketplaceReceiptResponse(c.json(result), result);
    } catch (error) {
      return listingErrorResponse(error, ["command-rejected", ...listingChangeErrors]);
    }
  });

  // Order Capacity is inert in this slice: the setting and its events
  // publish, but nothing enforces them yet (no new order intake is
  // refused). Enforcement is a later slice.
  app.get("/order-capacity", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      return c.json(await services.getSellerOrderCapacity(access.actor.accountId));
    } catch (error) {
      return listingErrorResponse(error, []);
    }
  });

  app.post("/order-capacity", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      const result = await services.setSellerOrderCapacity(
        {
          accountId: access.actor.accountId,
          maxOpenOrders: parseMaxOpenOrders(body.maxOpenOrders ?? body.max_open_orders),
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(c.json(result), result);
    } catch (error) {
      return listingErrorResponse(error, ["order-capacity-invalid", "command-rejected", ...listingChangeErrors]);
    }
  });

  app.delete("/order-capacity", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const result = await services.clearSellerOrderCapacity(
        { accountId: access.actor.accountId, ...listingAttemptInput(c) },
        context,
      );

      return marketplaceReceiptResponse(c.json(result), result);
    } catch (error) {
      return listingErrorResponse(error, ["command-rejected", ...listingChangeErrors]);
    }
  });

  app.post("/listing-availability/away-window", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      const result = await services.scheduleSellerAwayWindow(
        {
          accountId: access.actor.accountId,
          startsAt: parseAwayWindowInstant(body.startsAt),
          endsAt: parseAwayWindowEndInstant(body.endsAt),
          reasonCategory: parseRequiredSellerListingAvailabilityReason(body.reasonCategory),
          scope: parseAwayScope(body.scope),
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(c.json(result), result);
    } catch (error) {
      return listingErrorResponse(error, [
        "availability-reason-invalid",
        "away-window-reason-required",
        "away-window-instant-required",
        "command-rejected",
        ...listingChangeErrors,
      ]);
    }
  });

  app.delete("/listing-availability/away-window", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const result = await services.cancelScheduledAwayWindow(
        { accountId: access.actor.accountId, ...listingAttemptInput(c) },
        context,
      );

      return marketplaceReceiptResponse(c.json(result), result);
    } catch (error) {
      return listingErrorResponse(error, ["command-rejected", ...listingChangeErrors]);
    }
  });

  app.post("/listings/preview", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const body = await readJsonFields(c);

      const listingId = previewedListingId(body.listingId);
      const quoted = { accountId: access.actor.accountId, priceAmount: String(body.priceAmount ?? "") };
      const preview =
        listingId === undefined
          ? await services.previewListingTerms(quoted)
          : await services.previewListingPrice({ ...quoted, listingId });

      return c.json(preview);
    } catch (error) {
      return listingErrorResponse(error, ["command-rejected", "id-invalid", "listing-not-found", "price-below-fee"]);
    }
  });

  app.post("/listings/evidence-readiness/preview", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const body = await readJsonFields(c);

      return c.json(
        await services.previewListingEvidenceReadiness({
          accountId: access.actor.accountId,
          inventoryItemId: parseTypedIdBoundary(body.inventoryItemId, "inv", "inventoryItemId"),
          priceAmount: String(body.priceAmount ?? "0"),
          now: new Date().toISOString(),
        }),
      );
    } catch (error) {
      return listingErrorResponse(error, ["id-invalid", "inventory-item-not-found", "command-rejected"]);
    }
  });

  app.get("/listings/fee-lock-report", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      const result = await services.listSellerListingFeeLockReport({
        accountId: access.actor.accountId,
        ...parsePage(c, 100),
      });

      return c.json({
        items: result.items,
        total: result.total,
        count: result.items.length,
      });
    } catch (error) {
      return listingErrorResponse(error, ["query-invalid"]);
    }
  });

  app.post("/listing-draft-intents/:id/claim", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const anonymousOwnerId = requireAnonymousListingDraftOwnerId(c);
      if (!anonymousOwnerId) {
        return c.json(
          {
            error: {
              code: "anonymous_listing_draft_required",
              message: t("marketplace.features.listings.api.route.anonymous.listing.draft.required"),
            },
          },
          400,
        );
      }

      return c.json(
        await services.claimAnonymousListingDraftIntent({
          anonymousOwnerId,
          intentId: commandAddressId(c),
          accountId: access.actor.accountId,
        }),
      );
    } catch (error) {
      return listingErrorResponse(error, ["id-invalid", "command-rejected"]);
    }
  });

  app.get("/listings/:id", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      const listing = await services.getSellerListing(c.req.param("id"), access.actor.accountId);

      if (!listing) {
        return c.json(
          { error: { code: "not_found", message: t("marketplace.features.listings.api.route.listing.not.found") } },
          404,
        );
      }

      const { publicationScope, evidenceReadiness } = await services.getListingReadiness({
        accountId: access.actor.accountId,
        listingId: c.req.param("id"),
        now: new Date().toISOString(),
      });
      return c.json({ ...listing, publication_scope: publicationScope, evidence_readiness: evidenceReadiness });
    } catch (error) {
      return listingErrorResponse(error, ["listing-not-found"]);
    }
  });

  app.get("/listings/:id/evidence-coverage", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      return c.json(
        await services.getListingEvidenceCoverage({
          accountId: access.actor.accountId,
          listingId: c.req.param("id"),
          now: parseMoment(c.req.query("now")),
        }),
      );
    } catch (error) {
      return listingErrorResponse(error, ["query-invalid", "listing-not-found"]);
    }
  });

  app.get("/listings/:id/fee-history", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) {
        return access.response;
      }

      const items = await services.listSellerListingFeeHistory({
        listingId: c.req.param("id"),
        accountId: access.actor.accountId,
      });

      return c.json({
        items,
        total: items.length,
        count: items.length,
      });
    } catch (error) {
      return listingErrorResponse(error, ["listing-not-found"]);
    }
  });

  app.post("/listings", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const formData = isMultipartRequest(c) ? await c.req.formData() : null;
      if (formData) {
        const allowedFormKeys = new Set([
          "inventoryItemId",
          "priceAmount",
          "priceCurrencyCode",
          "quantityCap",
          "maxUnitsPerOrder",
          "maxUnitsPerDay",
          "maxUnitsPerCustomerAccount",
          "inventorySnapshot",
          "listingIdOverride",
          "evidence",
          "listingPhotoAltText",
          "publicationScope",
          "idempotencyKey",
          "requestHash",
        ]);
        const unknownKey = [...formData.keys()].find((key) => !allowedFormKeys.has(key));
        if (unknownKey)
          throw new MarketplaceListingRequestError(
            "unknown-field",
            `Listing create contains unknown field '${unknownKey}'.`,
          );
      }
      const body = formData
        ? {
            inventoryItemId: formValue(formData, "inventoryItemId"),
            priceAmount: formValue(formData, "priceAmount"),
            priceCurrencyCode: formValue(formData, "priceCurrencyCode"),
            quantityCap: formValue(formData, "quantityCap"),
            maxUnitsPerOrder: formValue(formData, "maxUnitsPerOrder"),
            maxUnitsPerDay: formValue(formData, "maxUnitsPerDay"),
            maxUnitsPerCustomerAccount: formValue(formData, "maxUnitsPerCustomerAccount"),
            inventorySnapshot: formValue(formData, "inventorySnapshot"),
            listingIdOverride: formValue(formData, "listingIdOverride"),
            publicationScope: formValue(formData, "publicationScope") || undefined,
            idempotencyKey: formValue(formData, "idempotencyKey") || undefined,
            requestHash: formValue(formData, "requestHash") || undefined,
          }
        : await readJsonFields(c);
      const listingPhotoUploads = formData ? await parseListingPhotoUploads(formData) : [];

      assertClosedObject(
        body,
        [
          "inventoryItemId",
          "priceAmount",
          "priceCurrencyCode",
          "quantityCap",
          "maxUnitsPerOrder",
          "maxUnitsPerDay",
          "maxUnitsPerCustomerAccount",
          "purchaseLimits",
          "inventorySnapshot",
          "listingIdOverride",
          "publicationScope",
          "idempotencyKey",
          "requestHash",
        ],
        "Listing create",
      );
      assertClosedPurchaseLimits(body);
      assertPriceCurrencyInput(body.priceCurrencyCode);
      if (
        body.publicationScope !== undefined &&
        body.publicationScope !== "native" &&
        body.publicationScope !== "channel-only"
      ) {
        throw new MarketplaceListingRequestError("unknown-field", "Listing publication scope is invalid.");
      }
      if (body.publicationScope === "channel-only" && typeof body.priceAmount !== "string") {
        throw new MarketplaceListingDomainError(
          "command-rejected",
          "Channel-only reference amount must be a string paired with currency.",
        );
      }
      const inventorySnapshot = parseInventorySnapshot(body);
      const attempt = listingAttemptInput(c, body);
      const result = inventorySnapshot
        ? await services.createListingFromInventorySnapshot(
            {
              accountId: access.actor.accountId,
              ...inventorySnapshot,
              priceAmount: String(body.priceAmount ?? ""),
              priceCurrencyCode: String(body.priceCurrencyCode ?? ""),
              quantityCap: parseNewListingQuantity(body.quantityCap),
              purchaseLimits: parsePurchaseLimits(body),
              publicationScope: body.publicationScope as "native" | "channel-only" | undefined,
              listingPhotoUploads,
              signal: c.req.raw.signal,
              listingIdOverride: parseListingIdOverride(body.listingIdOverride),
              ...attempt,
            },
            context,
          )
        : await services.createListing(
            {
              accountId: access.actor.accountId as AccountId,
              inventoryItemId: attemptTargetId(parseTypedIdBoundary(body.inventoryItemId, "inv", "inventoryItemId")),
              priceAmount: String(body.priceAmount ?? ""),
              priceCurrencyCode: String(body.priceCurrencyCode ?? ""),
              quantityCap: parseNewListingQuantity(body.quantityCap),
              purchaseLimits: parsePurchaseLimits(body),
              publicationScope: body.publicationScope as "native" | "channel-only" | undefined,
              listingPhotoUploads,
              signal: c.req.raw.signal,
              listingIdOverride: parseListingIdOverride(body.listingIdOverride),
              ...attempt,
            },
            context,
          );

      return marketplaceReceiptResponse(
        c.json(
          {
            id: result.listingId,
            version: result.version,
            status: "draft",
            feeQuoteFingerprint: result.feeQuoteFingerprint,
            state: result.state,
          },
          201,
        ),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "unknown-field",
        "price-currency-invalid",
        "id-invalid",
        "inventory-snapshot-invalid",
        "listing-not-found",
        "inventory-item-not-found",
        "shipping-measure-missing",
        "ship-from-address-missing",
        "certification-number-invalid",
        "command-rejected",
        "price-below-fee",
        "evidence-invalid",
        "photos-busy",
        "photos-too-slow",
        ...authoredTextListingErrors,
        ...listingAttemptErrors,
      ]);
    }
  });

  app.post("/listings/:id/photos", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      if (!isMultipartRequest(c)) {
        throw new MarketplaceListingRequestError(
          "photo-multipart-required",
          t("marketplace.features.listings.api.route.listing.photo.multipart"),
        );
      }
      const formData = await c.req.formData();
      const result = await services.addListingPhotos(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          listingPhotoUploads: await parseListingPhotoUploads(formData),
          signal: c.req.raw.signal,
        },
        context,
      );

      return c.json({ id: result.listingId, version: result.version, status: "photos-added" });
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "photo-multipart-required",
        "listing-not-found",
        "command-rejected",
        "changed-meanwhile",
        "evidence-invalid",
        "photos-busy",
        "photos-too-slow",
        ...authoredTextListingErrors,
      ]);
    }
  });

  app.post("/listings/:id/photos/reorder", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);
      const result = await services.reorderListingPhotos(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          orderedPhotoIds: orderedPhotoIds(body.orderedPhotoIds ?? body.ordered_photo_ids),
        },
        context,
      );
      return c.json({ id: result.listingId, version: result.version, status: "photos-reordered" });
    } catch (error) {
      return listingErrorResponse(error, ["id-invalid", "listing-not-found", "command-rejected", "changed-meanwhile"]);
    }
  });

  app.post("/listings/:id/photos/views", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);
      const result = await services.classifyListingPhotos(
        { accountId: access.actor.accountId, listingId: commandAddressId(c), views: photoViews(body.views) },
        context,
      );
      return c.json({ id: result.listingId, version: result.version, status: "photos-classified" });
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "command-rejected",
        "changed-meanwhile",
        "photo-view-gone",
        "photo-view-taken",
        "photo-view-same-picture",
      ]);
    }
  });

  app.post("/listings/:id/photos/:photoId/classify", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);
      const result = await services.classifyListingPhoto(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          photoId: c.req.param("photoId"),
          slotId: parseOptionalString(body.slotId),
          viewKind: parseOptionalString(body.viewKind),
          altText: parseOptionalString(body.altText),
          capturedAt: parseOptionalString(body.capturedAt),
        },
        context,
      );
      return c.json({ id: result.listingId, version: result.version, status: "photo-classified" });
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "command-rejected",
        "changed-meanwhile",
        ...authoredTextListingErrors,
      ]);
    }
  });

  app.post("/listings/:id/photos/:photoId/replace", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      if (!isMultipartRequest(c)) {
        throw new MarketplaceListingRequestError(
          "photo-multipart-required",
          t("marketplace.features.listings.api.route.listing.photo.replacement.multipart"),
        );
      }
      const formData = await c.req.formData();
      const file = formData.get("listingPhoto");
      if (!(file instanceof File)) {
        throw new MarketplaceListingRequestError(
          "photo-replacement-required",
          t("marketplace.features.listings.api.route.listing.photo.replacement.required"),
        );
      }
      const upload = await fileToPhotoUpload(file, formValue(formData, "listingPhotoAltText"));
      if (!upload) {
        throw new MarketplaceListingRequestError(
          "photo-replacement-required",
          t("marketplace.features.listings.api.route.listing.photo.replacement.required"),
        );
      }
      const result = await services.replaceListingPhoto(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          replacedPhotoId: c.req.param("photoId"),
          upload,
          slotId: parseOptionalString(formValue(formData, "slotId")),
          viewKind: parseOptionalString(formValue(formData, "viewKind")),
          capturedAt: parseOptionalString(formValue(formData, "capturedAt")),
          signal: c.req.raw.signal,
        },
        context,
      );
      return c.json({ id: result.listingId, version: result.version, status: "photo-replaced" });
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "photo-multipart-required",
        "photo-replacement-required",
        "listing-not-found",
        "command-rejected",
        "changed-meanwhile",
        "evidence-invalid",
        "photos-busy",
        "photos-too-slow",
        ...authoredTextListingErrors,
      ]);
    }
  });

  app.delete("/listings/:id/photos/:photoId", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing"),
            },
          },
          401,
        );
      }

      const result = await services.removeListingPhoto(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          photoId: c.req.param("photoId"),
        },
        context,
      );
      return c.json({ id: result.listingId, version: result.version, status: "photo-removed" });
    } catch (error) {
      return listingErrorResponse(error, ["id-invalid", "listing-not-found", "command-rejected", "changed-meanwhile"]);
    }
  });

  app.post("/listings/:id/price", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.2"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      assertClosedObject(
        body,
        ["priceAmount", "priceCurrencyCode", "feeQuoteFingerprint", "idempotencyKey", "requestHash"],
        "Listing price update",
      );
      assertPriceCurrencyInput(body.priceCurrencyCode);
      const result = await services.updateListingPrice(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          priceAmount: String(body.priceAmount ?? ""),
          priceCurrencyCode: String(body.priceCurrencyCode ?? ""),
          feeQuoteFingerprint: typeof body.feeQuoteFingerprint === "string" ? body.feeQuoteFingerprint : null,
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "price-updated" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "unknown-field",
        "price-currency-invalid",
        "listing-not-found",
        "command-rejected",
        "price-below-fee",
        "fee-quote-stale",
        ...listingChangeErrors,
      ]);
    }
  });

  app.post("/listings/prices/bulk", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.7"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);
      const batch = parseBulkListingPriceUpdates(body, c.req.header("Idempotency-Key"));

      const outcomes = await services.applyBulkListingPriceUpdates(
        { accountId: access.actor.accountId, batchId: batch.batchId, updates: batch.updates },
        context,
      );

      const items = outcomes.map(({ message, ...outcome }) => ({
        ...outcome,
        ...(message === undefined ? {} : { message: t("marketplace.features.listings.api.route.request.failed") }),
      }));
      return c.json({ items, total: items.length, count: items.length });
    } catch (error) {
      return listingErrorResponse(error, [
        "unknown-field",
        "price-currency-invalid",
        "bulk-price-update-invalid",
        ...listingAttemptErrors,
      ]);
    }
  });

  app.get("/listings/batch/:batchId", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.view");
      if (access.response) return access.response;
      const bulk = c.req.query("bulk");
      const reference = listingRecoveryReferenceSchema.safeParse({
        batchId: c.req.param("batchId"),
        mutationKind: c.req.query("family"),
        bulk: bulk === "true" ? true : bulk === "false" ? false : undefined,
      });
      if (!reference.success)
        throw new MarketplaceAttemptError("invalid_attempt", "A valid Listing recovery reference is required.");
      return c.json(await services.recoverListingBatch(access.actor.accountId, reference.data));
    } catch (error) {
      return listingErrorResponse(error, ["unknown-field", "id-invalid", ...listingAttemptErrors]);
    }
  });

  app.post("/listings/batch/prepare", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const context = c.get("context");
      if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
      const parsed = listingRecoveryPreparationSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new MarketplaceAttemptError("invalid_attempt", "Invalid Listing preparation.");
      return c.json(await services.prepareListingRecovery(access.actor.accountId, parsed.data, context));
    } catch (error) {
      if (error instanceof ZodError)
        return listingErrorResponse(new MarketplaceAttemptError("invalid_attempt", "Invalid Listing preparation."), [
          ...listingAttemptErrors,
        ]);
      return listingErrorResponse(error, ["unknown-field", "id-invalid", ...listingAttemptErrors]);
    }
  });

  app.post("/listings/batch/retry", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;
      const context = c.get("context");
      if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
      const parsed = listingRecoveryReferenceSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success || !parsed.data.bulk)
        throw new MarketplaceAttemptError("invalid_attempt", "A bulk Listing recovery reference is required.");
      const reference = parsed.data;
      const accountId = access.actor.accountId;
      const recovery = await services.recoverListingBatch(accountId, reference);
      if (recovery.retryTargetIds.length === 0) return c.json({ recovery, sent: [] });
      const batch = parseListingLifecycleBatch({
        batchId: reference.batchId,
        family: reference.mutationKind,
        listingIds: recovery.retryTargetIds,
      });
      const result = await services.applyListingBatch({ accountId, ...batch }, context);
      const outcomes = new Map(result.items.map((item) => [item.targetId, item.outcome]));
      return c.json({
        recovery: listingRecoveryResult(
          reference,
          recovery.items.map((item) =>
            item.outcome === "unknown"
              ? { targetId: item.targetId, outcome: outcomes.get(item.targetId) ?? "ambiguous" }
              : item,
          ),
        ),
        sent: recovery.retryTargetIds.map((targetId) => ({
          targetId,
          outcome: outcomes.get(targetId) ?? ("ambiguous" as const),
        })),
      });
    } catch (error) {
      return listingErrorResponse(error, ["unknown-field", "id-invalid", ...listingAttemptErrors]);
    }
  });

  app.post("/listings/batch", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.7"),
            },
          },
          401,
        );
      }

      const batch = parseListingLifecycleBatch(await readJsonFields(c), c.req.header("Idempotency-Key"));
      const result = await services.applyListingBatch({ accountId: access.actor.accountId, ...batch }, context);
      const items = result.items.map(({ message, ...item }) => ({
        ...item,
        ...(message === undefined ? {} : { message: t("marketplace.features.listings.api.route.request.failed") }),
      }));
      return c.json({
        batchId: result.batchId,
        family: result.family,
        items,
        total: items.length,
        count: items.length,
      });
    } catch (error) {
      return listingErrorResponse(error, ["unknown-field", "id-invalid", ...listingAttemptErrors]);
    }
  });

  app.post("/listings/:id/quantity-cap", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.3"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      const result = await services.updateListingQuantityCap(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          // Only an explicit null offers everything in stock: a caller that left the quantity out is refused.
          quantityCap: body.quantityCap === null ? null : Number(body.quantityCap ?? 0),
          purchaseLimits:
            body.purchaseLimits && typeof body.purchaseLimits === "object" ? parsePurchaseLimits(body) : undefined,
          feeQuoteFingerprint: typeof body.feeQuoteFingerprint === "string" ? body.feeQuoteFingerprint : null,
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "quantity-cap-updated" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "inventory-item-not-found",
        "quantity-exceeds-stock",
        "listed-elsewhere",
        "outside-listing-unavailable",
        "command-rejected",
        "price-below-fee",
        "fee-quote-stale",
        ...listingChangeErrors,
      ]);
    }
  });

  app.post("/listings/:id/purchase-limits", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.3"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      const result = await services.updateListingPurchaseLimits(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          purchaseLimits: parsePurchaseLimits(body),
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "purchase-limits-updated" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "command-rejected",
        ...listingChangeErrors,
      ]);
    }
  });

  app.post("/listings/:id/certification-number", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) return access.response;

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.4"),
            },
          },
          401,
        );
      }

      const body: unknown = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new MarketplaceListingRequestError("unknown-field", "Certification number request must be an object.");
      }
      const input = body as Record<string, unknown>;
      assertClosedObject(
        input,
        ["certificationNumber", "idempotencyKey", "requestHash"],
        "Certification number request",
      );
      const result = await services.setListingCertificationNumber(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          certificationNumber: typeof input.certificationNumber === "string" ? input.certificationNumber : "",
          ...listingAttemptInput(c, input),
        },
        context,
      );
      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "certification-number-set" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "unknown-field",
        "listing-not-found",
        "command-rejected",
        "certification-number-invalid",
        "item-details-loading",
        ...listingChangeErrors,
      ]);
    }
  });

  app.post("/listings/:id/publish", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.4"),
            },
          },
          401,
        );
      }

      const body = await readJsonFields(c);

      const result = await services.publishListing(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          feeQuoteFingerprint: typeof body.feeQuoteFingerprint === "string" ? body.feeQuoteFingerprint : null,
          ...listingAttemptInput(c, body),
        },
        context,
      );

      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "published" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "inventory-item-not-found",
        "quantity-exceeds-stock",
        "quantity-sold",
        "listed-elsewhere",
        "outside-listing-unavailable",
        "command-rejected",
        "certification-number-required",
        "item-details-loading",
        "evidence-incomplete",
        "fee-quote-stale",
        ...listingChangeErrors,
      ]);
    }
  });

  app.post("/listings/:id/pause", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.5"),
            },
          },
          401,
        );
      }

      const result = await services.pauseListing(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          ...listingAttemptInput(c, await readJsonFields(c)),
        },
        context,
      );

      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "paused" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "command-rejected",
        ...listingChangeErrors,
      ]);
    }
  });

  app.post("/listings/:id/withdraw", async (c) => {
    try {
      const access = requireListingAccess(c, "listings.manage");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("marketplace.features.listings.api.route.authentication.context.missing.6"),
            },
          },
          401,
        );
      }

      const result = await services.withdrawListing(
        {
          accountId: access.actor.accountId,
          listingId: commandAddressId(c),
          ...listingAttemptInput(c, await readJsonFields(c)),
        },
        context,
      );

      return marketplaceReceiptResponse(
        c.json({ id: result.listingId, version: result.version, status: "withdrawn" }),
        result,
      );
    } catch (error) {
      return listingErrorResponse(error, [
        "id-invalid",
        "listing-not-found",
        "command-rejected",
        ...listingChangeErrors,
      ]);
    }
  });

  return app;
}

export function createPublicListingRoutes(
  services: MarketplaceListingServices,
  resolveRateLimitRule?: RateLimitRuleResolver,
) {
  const app = new Hono<MarketplaceApiEnv>();
  const resolveRule = resolveRateLimitRule ?? (async (_surface: string, defaults) => defaults);
  const anonymousListingDraftCaptureRateLimiter = createPolicyBackedRateLimiter(
    ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_SURFACE,
    { max: ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_MAX, windowMs: ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_WINDOW_MS },
    resolveRule,
    { keyPrefix: "marketplace:anonymous-listing-draft-capture" },
  );
  const publicStandardTermsPreviewRateLimiter = createPolicyBackedRateLimiter(
    PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_SURFACE,
    { max: PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_MAX, windowMs: PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_WINDOW_MS },
    resolveRule,
    { keyPrefix: "marketplace:public-standard-terms-preview" },
  );

  app.post("/guest/listing-draft-intents", async (c) => {
    try {
      const anonymousOwnerId = requireAnonymousListingDraftOwnerId(c);
      if (!anonymousOwnerId) {
        return c.json(
          {
            error: {
              code: "anonymous_listing_draft_required",
              message: t("marketplace.features.listings.api.route.anonymous.listing.draft.required"),
            },
          },
          400,
        );
      }

      const rateLimit = await anonymousListingDraftCaptureRateLimiter.check(c.req.raw);
      if (rateLimit.limited) {
        const response = rateLimitedResponse(
          t("marketplace.features.listings.api.route.anonymous.request.rate.limited"),
          rateLimit.retryAfterSeconds,
        );
        return c.json(response.body, 429, response.headers);
      }

      const body = await readJsonFields(c);

      return c.json(
        await services.createAnonymousListingDraftIntent({
          anonymousOwnerId,
          ...parseAnonymousListingDraftBody(body),
        }),
        201,
      );
    } catch (error) {
      return listingErrorResponse(error, ["unknown-field", "price-currency-invalid", "command-rejected"]);
    }
  });

  app.post("/terms/public-standard/listing-preview", async (c) => {
    try {
      const rateLimit = await publicStandardTermsPreviewRateLimiter.check(c.req.raw);
      if (rateLimit.limited) {
        const response = rateLimitedResponse(
          t("marketplace.features.listings.api.route.public.standard.terms.preview.rate.limited"),
          rateLimit.retryAfterSeconds,
        );
        return c.json(response.body, 429, response.headers);
      }

      const body = await readJsonFields(c);

      return c.json(
        await services.previewPublicStandardListingTerms({
          priceAmount: String(body.priceAmount ?? ""),
        }),
      );
    } catch (error) {
      return listingErrorResponse(error, ["command-rejected", "price-below-fee"]);
    }
  });

  app.get("/products/:productId/market-summary", async (c) => {
    try {
      const summary = await services.getMarketSummaryForItem(c.req.param("productId"));
      return c.json(summary);
    } catch (error) {
      return listingErrorResponse(error, []);
    }
  });

  app.get("/products/:productId/listings", async (c) => {
    try {
      const ids = c.req.queries("listingId");
      if (ids && (ids.length !== 1 || !ids[0]?.trim() || ids[0].includes("\0"))) {
        return c.json({ error: { code: "invalid_input" } }, 400);
      }
      const productId = c.req.param("productId");
      const rows = ids
        ? await services.listItemListings(productId, ids[0])
        : await services.listItemListings(productId);
      // Anyone may call this route, so each item is copied key by key: a wider row from the service cannot leave here.
      const items = rows.map(toMarketplaceItemListingRow);
      // A full answer may not be all there is; the summary counts the same Listings.
      const total =
        ids || items.length < MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE
          ? items.length
          : Math.max(items.length, (await services.getMarketSummaryForItem(productId)).active_listing_count);
      return c.json({
        items,
        total,
        count: items.length,
      });
    } catch (error) {
      return listingErrorResponse(error, []);
    }
  });

  return app;
}
