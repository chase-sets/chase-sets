import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { parseCheckoutOrderingSourceType } from "@chase-sets/checkout-order-source";
import { conflictResponse } from "@chase-sets/http/responses";
import { isStoreConflict } from "@chase-sets/platform-runtime/commit-outcome";
import { isDomainError } from "@chase-sets/platform-runtime/error-handler";
import { isUnhandledVariant } from "@chase-sets/primitives/unhandled-variant";
import { normalizeShippingOption, OrderingDomainError } from "../domain/common";
import type { OrderingApiEnv } from "../../../api";
import type { CheckoutOrderLineSnapshot, OrderingOrderServices } from "./runtime";
import type { OrderingOrderReviewOutcome } from "../integrations/reputation/reputation-queries";
import type { OrderCleanupAuthorityReport } from "./cleanup-authority";
import type { AccountId } from "@chase-sets/primitives/typed-ids";

function requireOrderAccess(
  c: {
    get(key: "actor"): OrderingApiEnv["Variables"]["actor"];
  },
  permission: "orders.view" | "orders.manage",
  options: Readonly<{ allowGuestCheckout?: boolean }> = {},
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("ordering.features.orders.api.route.authentication.required"),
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
    if (options.allowGuestCheckout && actor.permissions.includes("guest-checkout.manage")) {
      return { actor, response: null };
    }

    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authorization_forbidden", message: t("ordering.features.orders.api.route.forbidden") },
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

function requireCheckoutAccess(c: { get(key: "actor"): OrderingApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("ordering.features.orders.api.route.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

/**
 * What a caller is told when Ordering, or a context it asked, refused on purpose. Any other error is
 * thrown on: the API's error handler logs it and answers 500, which gives away none of its text and does
 * not claim that nothing was saved.
 */
function refusalOf(error: unknown): Readonly<{ code: string; message: string }> {
  if (error instanceof OrderingDomainError && !isUnhandledVariant(error)) {
    return { code: error.code, message: error.message };
  }
  const { status, body } = (error ?? {}) as Readonly<{
    status?: unknown;
    body?: Readonly<{ error?: Readonly<{ code?: unknown; message?: unknown }> }> | null;
  }>;
  const refused = body?.error;
  // A 408 is an answer nobody waited for, not a refusal.
  if (refused && typeof status === "number" && status >= 400 && status < 500 && status !== 408) {
    return {
      code: typeof refused.code === "string" ? refused.code : "validation_failed",
      message:
        typeof refused.message === "string" && refused.message.trim()
          ? refused.message
          : t("ordering.features.orders.api.route.request.failed"),
    };
  }
  // The error handler would answer a conflict with the event store's own words.
  if ((error as { code?: unknown } | null)?.code === "concurrency_conflict") {
    throw new Error("Ordering's events changed during a request.", { cause: error });
  }
  // It would also call another context's rule a refusal, such as that a stored policy can't be read.
  if (isDomainError(error) && !(error instanceof OrderingDomainError)) {
    throw new Error("Another context's rule stopped an order request.", { cause: error });
  }
  throw error;
}

/** A cancellation is one transaction, so when another change of the order was saved first, nothing of it was. */
function cancellationRefusedResponse(c: { json: (body: unknown, status?: number) => Response }, error: unknown) {
  if (isStoreConflict(error)) {
    return c.json(conflictResponse(t("ordering.features.orders.api.route.changed.meanwhile")), 409);
  }
  return c.json({ error: refusalOf(error) }, 400);
}

async function readOrderReviewOutcome(
  services: OrderingOrderServices,
  orderId: string,
  actor: OrderingApiEnv["Variables"]["actor"],
): Promise<OrderingOrderReviewOutcome> {
  if (!actor || !canViewReviewOpportunity(actor)) return { status: "unavailable", opportunity: null };
  try {
    return await services.getOrderReviewOpportunity(orderId, actor.accountId);
  } catch {
    return { status: "unavailable", opportunity: null };
  }
}

/** The event store takes no order whose lines do not fit in its event; the buyer is told what to do about it. */
function cartTooLargeResponse(c: { json: (body: unknown, status?: number) => Response }, error: unknown) {
  if ((error as { code?: unknown } | null)?.code !== "payload_too_large") {
    return null;
  }
  return c.json(
    { error: { code: "cart_too_large", message: t("ordering.features.orders.api.route.cart.too.large") } },
    400,
  );
}

/**
 * Mirrors payments' `fee_quote_stale` 409 handling (m109): the
 * authenticity-check fee quote the buyer saw at checkout opt-in time must
 * match Ordering's authoritative recomputation at order-creation time. A
 * mismatch (order value or policy changed between opt-in and submission)
 * is rejected with a fresh quote rather than silently charging a different
 * amount than what the buyer confirmed.
 */
function staleAuthenticityFeeQuoteResponse(c: { json: (body: unknown, status?: number) => Response }, error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (!message.startsWith("authenticity_fee_quote_stale:")) {
    return null;
  }
  const quote = JSON.parse(message.slice("authenticity_fee_quote_stale:".length));
  return c.json(
    {
      error: {
        code: "authenticity_fee_quote_stale",
        message: t("ordering.features.orders.api.route.authenticity.fee.quote.stale"),
      },
      authenticity_check_offer: quote,
    },
    409,
  );
}

function canViewReviewOpportunity(actor: OrderingApiEnv["Variables"]["actor"]) {
  return Boolean(actor?.permissions.includes("reputation.view") && actor.permissions.includes("reputation.manage"));
}

function parseShippingAddress(value: unknown) {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    name: source.name === null || source.name === undefined ? "" : String(source.name),
    company: source.company === null || source.company === undefined ? null : String(source.company),
    line1: String(source.line1 ?? ""),
    line2: source.line2 === null || source.line2 === undefined ? null : String(source.line2),
    city: String(source.city ?? ""),
    state: String(source.state ?? ""),
    postalCode: String(source.postalCode ?? ""),
    country: String(source.country ?? "US"),
    phone: source.phone === null || source.phone === undefined ? null : String(source.phone),
    email: source.email === null || source.email === undefined ? null : String(source.email),
  };
}

function parseAuthenticityCheckOptIn(value: unknown) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.selected !== true) {
    return null;
  }
  const quoteFingerprint = String(record.quoteFingerprint ?? "").trim();
  if (!quoteFingerprint) {
    return null;
  }
  return { selected: true as const, quoteFingerprint };
}

/**
 * Reads a request body without letting a malformed payload throw. An
 * unparseable body is indistinguishable from an invalid one: both are 400.
 */
async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

/** A checkout request names its fields, so only a JSON object can be one. */
function parseCheckoutBody(body: unknown): Record<string, unknown> | null {
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function parseCheckoutLines(value: unknown): CheckoutOrderLineSnapshot[] {
  if (!Array.isArray(value)) return [];
  return value.map((line: Record<string, unknown>) => ({
    listingId: line.listingId === null || line.listingId === undefined ? null : String(line.listingId),
    cartLineId: line.cartLineId === null || line.cartLineId === undefined ? null : String(line.cartLineId),
    catalogItemId: String(line.catalogItemId ?? ""),
    productId: String(line.productId ?? ""),
    itemTitle: String(line.itemTitle ?? ""),
    itemSubtitle: line.itemSubtitle === null || line.itemSubtitle === undefined ? null : String(line.itemSubtitle),
    selectedOptions: Array.isArray(line.selectedOptions) ? line.selectedOptions : [],
    productSummary:
      line.productSummary === null || line.productSummary === undefined ? null : String(line.productSummary),
    quantity: Number(line.quantity ?? 0),
    fulfillmentMode: line.fulfillmentMode === "locked-listing" ? "locked-listing" : "optimize",
    lockedListingId:
      line.lockedListingId === null || line.lockedListingId === undefined ? null : String(line.lockedListingId),
    sellerPreferenceId:
      line.sellerPreferenceId === null || line.sellerPreferenceId === undefined
        ? null
        : String(line.sellerPreferenceId),
  }));
}

/** Reads the fields of a checkout request. One that cannot be read is the caller's fault, not a failure here. */
function readCheckoutRequest<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof OrderingDomainError) throw error;
    throw new OrderingDomainError(t("ordering.features.orders.api.route.checkout.body.unreadable"));
  }
}

function parseSourceType(value: unknown) {
  try {
    return parseCheckoutOrderingSourceType(value);
  } catch (error) {
    throw new OrderingDomainError((error as Error).message);
  }
}

function checkoutBodyInvalidResponse(c: { json: (body: unknown, status?: number) => Response }) {
  return c.json(
    {
      error: {
        code: "validation_failed",
        message: t("ordering.features.orders.api.route.checkout.body.invalid"),
      },
    },
    400,
  );
}

/**
 * The N8 request body is exactly `{ windowOpenedAt }`. No buyer, Order, or
 * source identity may travel in the body, so any additional property is
 * rejected rather than ignored.
 */
function parseCleanupAuthorityWindow(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const keys = Object.keys(body as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== "windowOpenedAt") {
    return null;
  }
  const windowOpenedAt = (body as Record<string, unknown>).windowOpenedAt;
  return typeof windowOpenedAt === "string" ? windowOpenedAt : null;
}

function cleanupAuthorityValidationResponse(c: { json: (body: unknown, status?: number) => Response }) {
  return c.json(
    {
      error: {
        code: "ordering_cleanup_authority_input_invalid",
        message: t("ordering.features.orders.api.route.cleanup.authority.invalid"),
      },
    },
    400,
  );
}

/**
 * The wire body is built field by field from the report so no raw event,
 * Hold, source, provider, credential, email, or exception is representable,
 * and the supplied Order id is never echoed back.
 */
function cleanupAuthorityResponseBody(report: OrderCleanupAuthorityReport) {
  return {
    schemaVersion: report.schemaVersion,
    state: report.state,
    retryable: report.retryable,
    orderStatus: report.orderStatus,
    cancellationStatusBefore: report.cancellationStatusBefore,
    holdCounts: {
      total: report.holdCounts.total,
      active: report.holdCounts.active,
      released: report.holdCounts.released,
      consumed: report.holdCounts.consumed,
      expired: report.holdCounts.expired,
    },
    orderStreamVersion: report.orderStreamVersion,
    holdStreamVersions: [...report.holdStreamVersions],
  };
}

const MAX_ACCEPTED_OFFER_IDS = 100;

function parseOfferIds(value: string | undefined): readonly string[] {
  const offerIds = (value ?? "").split(",").map((offerId) => offerId.trim());
  return [...new Set(offerIds.filter((offerId) => offerId.length > 0))];
}

export function createAccountPurchaseOrderRoutes(services: OrderingOrderServices) {
  const app = new Hono<OrderingApiEnv>();

  app.post("/purchases/checkout/preview", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const body = parseCheckoutBody(await readJsonBody(c));
    if (!body) {
      return checkoutBodyInvalidResponse(c);
    }

    try {
      const result = await services.previewCheckoutFulfillment(
        readCheckoutRequest(() => ({
          buyerAccountId: access.actor.accountId as AccountId,
          checkoutSessionId: String(body.checkoutSessionId ?? ""),
          sourceType: parseSourceType(body.sourceType),
          shippingOption: normalizeShippingOption(String(body.shippingOption ?? "standard")),
          shippingAddress:
            body.shippingAddress && typeof body.shippingAddress === "object"
              ? parseShippingAddress(body.shippingAddress)
              : null,
          optimizationGoal: body.optimizationGoal === "fewest-shipments" ? "fewest-shipments" : "lowest-total",
          authenticityCheckOptIn: Boolean(parseAuthenticityCheckOptIn(body.authenticityCheckOptIn)?.selected),
          lines: parseCheckoutLines(body.lines),
        })),
      );

      return c.json(result);
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.post("/purchases/checkout", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("ordering.features.orders.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const body = parseCheckoutBody(await readJsonBody(c));
    if (!body) {
      return checkoutBodyInvalidResponse(c);
    }
    // Nothing opens evidence windows any more. A checkout that names one must not become an ordinary sale.
    if ((c.req.header("x-evidence-window-id") ?? c.req.header("x-evidence-window-sub-invocation")) !== undefined) {
      return c.json({ error: { code: "evidence-window-source-failed" } }, 409);
    }

    try {
      const result = await services.createOrdersFromCheckout(
        readCheckoutRequest(() => ({
          buyerAccountId: access.actor.accountId as AccountId,
          checkoutSessionId: String(body.checkoutSessionId ?? ""),
          sourceType: parseSourceType(body.sourceType),
          shippingOption: normalizeShippingOption(String(body.shippingOption ?? "standard")),
          shippingAddress: parseShippingAddress(body.shippingAddress),
          optimizationGoal: body.optimizationGoal === "fewest-shipments" ? "fewest-shipments" : "lowest-total",
          fulfillmentPreviewRevision:
            typeof body.fulfillmentPreviewRevision === "string" ? body.fulfillmentPreviewRevision : null,
          acknowledgedMaterialChanges: body.acknowledgedMaterialChanges === true,
          customerAccountIsGuest:
            !access.actor.permissions.includes("orders.manage") &&
            access.actor.permissions.includes("guest-checkout.manage"),
          authenticityCheckOptIn: parseAuthenticityCheckOptIn(body.authenticityCheckOptIn),
          lines: parseCheckoutLines(body.lines),
        })),
        context,
      );

      return c.json({ ...result, status: "created" }, 201);
    } catch (error) {
      return (
        staleAuthenticityFeeQuoteResponse(c, error) ??
        cartTooLargeResponse(c, error) ??
        c.json({ error: refusalOf(error) }, 400)
      );
    }
  });

  // A confirm whose first answer was lost asks this before it previews stock its own orders may have taken.
  app.get("/purchases/checkout/orders", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    try {
      const found = await services.findCheckoutOrders({
        buyerAccountId: access.actor.accountId as AccountId,
        checkoutSessionId: c.req.query("checkoutSessionId") ?? "",
        sourceType: parseSourceType(c.req.query("sourceType")),
      });
      return c.json(found);
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.get("/purchases", async (c) => {
    const access = requireOrderAccess(c, "orders.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const [result, summary] = await Promise.all([
      services.listPurchases({
        buyerAccountId: access.actor.accountId,
        limit,
        offset,
      }),
      services.getPurchaseListSummary(access.actor.accountId),
    ]);

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
      limit,
      offset,
      summary,
    });
  });

  app.get("/purchases/accepted-offers", async (c) => {
    const access = requireOrderAccess(c, "orders.view");
    if (access.response) {
      return access.response;
    }

    const offerIds = parseOfferIds(c.req.query("offerIds"));
    if (offerIds.length === 0 || offerIds.length > MAX_ACCEPTED_OFFER_IDS) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("ordering.features.orders.api.route.accepted.offers.count"),
          },
        },
        400,
      );
    }

    const items = await services.listAcceptedOfferOrders({
      buyerAccountId: access.actor.accountId,
      offerIds,
    });

    return c.json({ items, count: items.length });
  });

  app.get("/purchases/:id", async (c) => {
    const access = requireOrderAccess(c, "orders.view", {
      allowGuestCheckout: true,
    });
    if (access.response) {
      return access.response;
    }

    const order = await services.getPurchase(c.req.param("id"), access.actor.accountId);
    if (!order) {
      return c.json(
        { error: { code: "not_found", message: t("ordering.features.orders.api.route.purchase.not.found") } },
        404,
      );
    }

    const reviewOutcome = await readOrderReviewOutcome(services, order.order_id, access.actor);
    return c.json({ ...order, reviewOutcome });
  });

  /**
   * The eighth UAT client operation on the authenticated account router.
   *
   * A read-only `POST`: the window instant is request state that does not
   * belong in a URL, and the operation observes complete Order, reservation,
   * and Hold histories without writing anything. It is classified
   * `read-model-neutral` in Ordering's `mutationConsistencyInventory` so
   * `check:structure` does not read it as an unclassified mutating surface.
   *
   * The handler exists only while the Inventory cleanup authority is mounted:
   * a host that reports `not-mounted` registers no route at all.
   */
  if (services.cleanupAuthority.kind === "available") {
    const cleanupAuthority = services.cleanupAuthority;

    app.post("/purchases/:id/cleanup-authority", async (c) => {
      const access = requireOrderAccess(c, "orders.view");
      if (access.response) {
        return access.response;
      }

      const context = c.get("context");
      if (!context) {
        return c.json(
          {
            error: {
              code: "authentication_required",
              message: t("ordering.features.orders.api.route.authentication.context.missing.4"),
            },
          },
          401,
        );
      }

      const windowOpenedAt = parseCleanupAuthorityWindow(await readJsonBody(c));
      if (windowOpenedAt === null) {
        return cleanupAuthorityValidationResponse(c);
      }

      const observation = await cleanupAuthority.observeBuyerOrderCleanupAuthority({
        orderId: c.req.param("id"),
        windowOpenedAt,
        buyerAccountId: access.actor.accountId,
        tenantId: String(context.tenantId),
      });

      switch (observation.outcome) {
        case "observed":
          return c.json(cleanupAuthorityResponseBody(observation.report));
        case "invalid-request":
          return cleanupAuthorityValidationResponse(c);
        case "not-found":
          return c.json(
            {
              error: {
                code: "ordering_cleanup_authority_not_found",
                message: t("ordering.features.orders.api.route.cleanup.authority.not.found"),
              },
            },
            404,
          );
        default:
          return c.json(
            {
              error: {
                code: "ordering_cleanup_authority_incomplete",
                message: t("ordering.features.orders.api.route.cleanup.authority.incomplete"),
              },
            },
            409,
          );
      }
    });
  }

  app.post("/purchases/:id/cancel", async (c) => {
    const access = requireOrderAccess(c, "orders.manage");
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("ordering.features.orders.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    try {
      const result = await services.cancelPurchase(
        {
          orderId: c.req.param("id"),
          buyerAccountId: access.actor.accountId,
        },
        context,
      );
      return c.json({ id: result.orderId, version: result.version, status: "cancelled" });
    } catch (error) {
      return cancellationRefusedResponse(c, error);
    }
  });

  return app;
}

export function createAccountSaleOrderRoutes(services: OrderingOrderServices) {
  const app = new Hono<OrderingApiEnv>();

  app.get("/sales", async (c) => {
    const access = requireOrderAccess(c, "orders.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const [result, summary] = await Promise.all([
      services.listSales({
        sellerAccountId: access.actor.accountId,
        limit,
        offset,
      }),
      services.getSaleListSummary(access.actor.accountId),
    ]);

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
      limit,
      offset,
      summary,
    });
  });

  // Read-only Open Order count for the authenticated seller (m127): the
  // authoritative "N" in the "N of M" Order Capacity display, counted from
  // the Ordering claim ledger so marketplace's seller settings surface never
  // counts orders client-side. Declared before `/sales/:id` so the literal
  // path wins over the id param.
  app.get("/sales/order-capacity", async (c) => {
    const access = requireOrderAccess(c, "orders.view");
    if (access.response) {
      return access.response;
    }

    const openOrderCount = await services.getSellerOpenOrderCount(access.actor.accountId);

    return c.json({ open_order_count: openOrderCount });
  });

  app.get("/sales/:id", async (c) => {
    const access = requireOrderAccess(c, "orders.view");
    if (access.response) {
      return access.response;
    }

    const order = await services.getSale(c.req.param("id"), access.actor.accountId);
    if (!order) {
      return c.json(
        { error: { code: "not_found", message: t("ordering.features.orders.api.route.sale.not.found") } },
        404,
      );
    }

    const reviewOutcome = await readOrderReviewOutcome(services, order.order_id, access.actor);
    return c.json({ ...order, reviewOutcome });
  });

  app.post("/sales/:id/cancel", async (c) => {
    const access = requireOrderAccess(c, "orders.manage");
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("ordering.features.orders.api.route.authentication.context.missing.3"),
          },
        },
        401,
      );
    }

    try {
      const result = await services.cancelSale(
        {
          orderId: c.req.param("id"),
          sellerAccountId: access.actor.accountId,
        },
        context,
      );
      return c.json({ id: result.orderId, version: result.version, status: "cancelled" });
    } catch (error) {
      return cancellationRefusedResponse(c, error);
    }
  });

  return app;
}
