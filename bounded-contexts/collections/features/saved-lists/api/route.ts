import { isGuestOwnerId } from "@chase-sets/auth-context";
import {
  createPolicyBackedRateLimiter,
  publicClientRequestKey,
  type RateLimitRuleResolver,
} from "@chase-sets/http/rate-limit";
import { Hono } from "hono";
import type { CollectionsApiEnv } from "../../../api";
import type {
  AddProductToSavedListRequest,
  CreateAnonymousSavedListIntentRequest,
  SavedListDestination,
  SavedListDiscoverySurface,
} from "./discovery-contracts";
import { SavedListDiscoveryError, type SavedListDiscoveryServices } from "./discovery-runtime";
import type { SavedListProductSelection } from "../domain/contracts";
import { parseStrictTypedUlid, type AccountId } from "@chase-sets/primitives/typed-ids";
import { requireAccess } from "./account-access";
import { additionAnalytics, recordSavedListAnalytics, type SavedListAnalyticsRecorder } from "./analytics-telemetry";
import { savedListCanonicalIdentifier, savedListCanonicalProduct } from "./anonymous-owner";
import { createSavedListRecoveryRoutes } from "./recovery-route";
import type { SavedListRecoveryServices } from "./recovery-runtime";
import { isSavedListRequestError } from "./request-errors";
import { t } from "./localization/translator";

const CAPTURE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const CAPTURE_RATE_LIMIT_MAX = 30;
const CAPTURE_RATE_LIMIT_SURFACE = "collections.saved-list.anonymous-capture";
const CAPTURE_SURFACE_RATE_LIMIT_MAX = 3_000;
const CAPTURE_SURFACE_RATE_LIMIT_SURFACE = "collections.saved-list.anonymous-capture-surface";

export function createGuestSavedListRoutes(
  services: SavedListDiscoveryServices,
  resolveRateLimitRule?: RateLimitRuleResolver,
) {
  const app = new Hono<CollectionsApiEnv>();
  const addressCaptureRateLimiter = createPolicyBackedRateLimiter(
    CAPTURE_RATE_LIMIT_SURFACE,
    { max: CAPTURE_RATE_LIMIT_MAX, windowMs: CAPTURE_RATE_LIMIT_WINDOW_MS },
    resolveRateLimitRule ?? (async (_surface, defaults) => defaults),
    { keyPrefix: "collections:anonymous-saved-list-capture" },
  );
  const surfaceCaptureRateLimiter = createPolicyBackedRateLimiter(
    CAPTURE_SURFACE_RATE_LIMIT_SURFACE,
    { max: CAPTURE_SURFACE_RATE_LIMIT_MAX, windowMs: CAPTURE_RATE_LIMIT_WINDOW_MS },
    resolveRateLimitRule ?? (async (_surface, defaults) => defaults),
    { keyPrefix: "collections:anonymous-saved-list-capture-surface" },
  );

  app.post("/saved-list-intents", async (c) => {
    const anonymousOwnerId = readAnonymousOwnerId(c.req.header("x-collections-anonymous-saved-list-id"));
    if (!anonymousOwnerId) {
      return c.json(
        {
          error: {
            code: "anonymous_saved_list_required",
            message: t("collections.features.savedLists.api.route.anonymous.owner.required"),
          },
        },
        400,
      );
    }
    // A guest chooses its own id, so one address is limited before it can use up what all guests share.
    const addressRateLimit = await addressCaptureRateLimiter.check(publicClientRequestKey(c.req.raw));
    if (addressRateLimit.limited) return rateLimitedResponse(addressRateLimit.retryAfterSeconds);
    const surfaceRateLimit = await surfaceCaptureRateLimiter.check("all");
    if (surfaceRateLimit.limited) return rateLimitedResponse(surfaceRateLimit.retryAfterSeconds);
    try {
      const request = await parseBody(
        c,
        (body): CreateAnonymousSavedListIntentRequest => ({
          sourcePath: parseText(body.sourcePath),
          sourceSurface: parseSurface(body.sourceSurface),
          product: parseProduct(body.product),
          productSummary: body.productSummary == null ? null : parseText(body.productSummary),
        }),
      );
      return c.json(
        {
          intent: await services.createAnonymousIntent({ ...request, anonymousOwnerId }),
          analyticsLabel: "saved-list.guest-intent-created" as const,
        },
        201,
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  return app;
}

export function createSavedListRoutes(
  services: SavedListDiscoveryServices,
  recorder?: SavedListAnalyticsRecorder,
  recovery?: SavedListRecoveryServices,
) {
  const app = new Hono<CollectionsApiEnv>();
  if (recovery) app.route("/", createSavedListRecoveryRoutes(recovery));

  app.get("/account/lists/recent", async (c) => {
    const access = requireAccess(c);
    if (access.response) return access.response;
    const items = await services.listRecent(access.actor.accountId as AccountId);
    return c.json({ items, count: items.length });
  });

  app.post("/account/list-additions", async (c) => {
    const access = requireAccess(c);
    if (access.response) return access.response;
    const context = c.get("context");
    if (!context) return missingContextResponse();
    try {
      const request = await parseBody(c, parseAdditionRequest);
      const { response, createReceipt } = await services.addProduct(
        { ...request, ownerAccountId: access.actor.accountId as AccountId },
        context,
      );
      recordSavedListAnalytics(recorder, additionAnalytics(response, request.sourceSurface, createReceipt));
      return c.json(response);
    } catch (error) {
      return errorResponse(error);
    }
  });

  app.get("/account/saved-list-intents/:id", async (c) => {
    const access = requireAccess(c);
    if (access.response) return access.response;
    const anonymousOwnerId = readAnonymousOwnerId(c.req.header("x-collections-anonymous-saved-list-id"));
    if (!anonymousOwnerId) {
      return c.json(
        {
          error: {
            code: "anonymous_saved_list_required",
            message: t("collections.features.savedLists.api.route.anonymous.owner.required"),
          },
        },
        400,
      );
    }
    try {
      return c.json(
        await services.prepareAnonymousClaim({
          anonymousOwnerId,
          intentId: savedListCanonicalIdentifier(c.req.param("id")),
          accountId: access.actor.accountId as AccountId,
        }),
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  app.post("/account/saved-list-intents/:id/claim", async (c) => {
    const access = requireAccess(c);
    if (access.response) return access.response;
    const context = c.get("context");
    if (!context) return missingContextResponse();
    const anonymousOwnerId = readAnonymousOwnerId(c.req.header("x-collections-anonymous-saved-list-id"));
    if (!anonymousOwnerId) {
      return c.json(
        {
          error: {
            code: "anonymous_saved_list_required",
            message: t("collections.features.savedLists.api.route.anonymous.owner.required"),
          },
        },
        400,
      );
    }
    try {
      const request = await parseBody(c, (body) => ({
        intentId: savedListCanonicalIdentifier(c.req.param("id")),
        destination: parseDestination(body.destination),
        trackedQuantity: Number(body.trackedQuantity),
        sourceSurface: parseSurface(body.sourceSurface),
      }));
      return c.json(
        await services.claimAnonymousIntent(
          { ...request, anonymousOwnerId, accountId: access.actor.accountId as AccountId },
          context,
        ),
      );
    } catch (error) {
      return errorResponse(error);
    }
  });

  return app;
}

function rateLimitedResponse(retryAfterSeconds: number) {
  return Response.json(
    {
      error: {
        code: "rate_limited",
        message: t("collections.features.savedLists.api.route.rate.limited"),
      },
    },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}

function missingContextResponse() {
  return Response.json(
    {
      error: {
        code: "authentication_required",
        message: t("collections.features.savedLists.api.route.authentication.context.missing"),
      },
    },
    { status: 401 },
  );
}

/** Reads the request, answering any part it cannot read as an invalid request. */
async function parseBody<T>(
  c: { req: { json(): Promise<unknown> } },
  parse: (body: Record<string, unknown>) => T,
): Promise<T> {
  const body = asRecord(await c.req.json().catch(() => null));
  try {
    return parse(body);
  } catch (error) {
    if (error instanceof SavedListDiscoveryError) throw error;
    throw new SavedListDiscoveryError("invalid-request", "Saved List request is invalid.");
  }
}

function parseAdditionRequest(value: Record<string, unknown>): AddProductToSavedListRequest {
  return {
    destination: parseDestination(value.destination),
    addCommandId: parseCommandId(value.addCommandId),
    lineId: parseStrictTypedUlid(parseText(value.lineId), "sll") as AddProductToSavedListRequest["lineId"],
    product: parseProduct(value.product),
    trackedQuantity: Number(value.trackedQuantity),
    sourceSurface: parseSurface(value.sourceSurface),
  };
}

function parseDestination(value: unknown): SavedListDestination {
  const destination = asRecord(value);
  const listId = parseStrictTypedUlid(parseText(destination.listId), "svl") as SavedListDestination["listId"];
  if (destination.kind === "new") {
    return {
      kind: "new",
      listId,
      createCommandId: parseCommandId(destination.createCommandId),
      title: parseText(destination.title),
    };
  }
  return { kind: "existing", listId };
}

function parseCommandId(value: unknown): AddProductToSavedListRequest["addCommandId"] {
  return parseStrictTypedUlid(parseText(value), "slc");
}

function parseText(value: unknown): string {
  const text = String(value ?? "");
  // PostgreSQL text cannot hold a NUL.
  if (text.includes("\u0000")) throw new SavedListDiscoveryError("invalid-request", "Saved List text is invalid.");
  return text;
}

function parseProduct(value: unknown): SavedListProductSelection {
  const [catalogItemId, productId, options] = savedListCanonicalProduct(value as SavedListProductSelection);
  return {
    catalogItemId: catalogItemId as SavedListProductSelection["catalogItemId"],
    productId: productId as SavedListProductSelection["productId"],
    selectedOptions: options.map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
  };
}

function parseSurface(value: unknown): SavedListDiscoverySurface {
  if (value === "search" || value === "item-detail") return value;
  throw new SavedListDiscoveryError("invalid-request", "Saved List source surface is invalid.");
}

function readAnonymousOwnerId(value: string | undefined) {
  try {
    const normalized = savedListCanonicalIdentifier(value);
    return isGuestOwnerId(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function errorResponse(error: unknown) {
  if (!(error instanceof SavedListDiscoveryError) && !isSavedListRequestError(error)) throw error;
  const detail = localizedError(error);
  return Response.json({ error: { code: detail.code, message: detail.message } }, { status: detail.status });
}

function localizedError(error: unknown) {
  const code = error instanceof SavedListDiscoveryError ? error.code : "invalid-request";
  switch (code) {
    case "product-retired":
      return { code, status: 409, message: t("collections.features.savedLists.api.route.product.retired") };
    case "product-not-found":
      return { code, status: 404, message: t("collections.features.savedLists.api.route.product.not.found") };
    case "catalog-unavailable":
      return { code, status: 503, message: t("collections.features.savedLists.api.route.catalog.unavailable") };
    case "list-not-found":
      return { code, status: 404, message: t("collections.features.savedLists.api.route.list.not.found") };
    case "list-unavailable":
      return { code, status: 409, message: t("collections.features.savedLists.api.route.list.unavailable") };
    case "intent-not-found":
      return { code, status: 404, message: t("collections.features.savedLists.api.route.intent.not.found") };
    case "intent-expired":
      return { code, status: 410, message: t("collections.features.savedLists.api.route.intent.expired") };
    case "intent-already-claimed":
      return { code, status: 409, message: t("collections.features.savedLists.api.route.intent.claimed") };
    case "intent-limit-reached":
      return { code, status: 409, message: t("collections.features.savedLists.api.route.intent.limit") };
    case "invalid-product":
      return { code, status: 400, message: t("collections.features.savedLists.api.route.product.invalid") };
    default:
      return {
        code: "invalid-request",
        status: 400,
        message: t("collections.features.savedLists.api.route.request.invalid"),
      };
  }
}
