import { t } from "../ui/localization/translator";
import { Hono } from "hono";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import { requireCatalogIntegrationControlPlanePermission } from "../../source-observations/api/admin-control-plane-rbac";
import { CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX } from "../domain/domain";
import { buildProviderScopeMappingCandidate, type ProviderScopeMappingConfidenceTier } from "../domain/mapping";
import type { ProviderScopeMappingServices } from "./runtime";
import { catalogScopeProductDomains, type CatalogScopeProductDomain } from "../../scope-registry/domain/contract";

const MANUAL_PROPOSAL_CONFIDENCE_TIERS: readonly ProviderScopeMappingConfidenceTier[] = [
  "exact",
  "high",
  "candidate",
  "generated",
  "manual",
];

function normalizeManualConfidence(value: unknown): ProviderScopeMappingConfidenceTier {
  return typeof value === "string" &&
    MANUAL_PROPOSAL_CONFIDENCE_TIERS.includes(value as ProviderScopeMappingConfidenceTier)
    ? (value as ProviderScopeMappingConfidenceTier)
    : "manual";
}

// ---------------------------------------------------------------------------
// Provider Scope Mapping review HTTP API
//
// Reachable from the deployable only over HTTP, mirroring the Catalog Alias
// review route (features/alias-equivalence/api/route.ts):
//
//   GET  /inbox                → unmapped-scope inbox (proposed mappings, grouped by scope record).
//   GET  /coverage/:scopeRecordId → the coverage matrix for one canonical scope record.
//   POST /commands              → accept / reject / revoke one or more mappings.
//   POST /propose                → manually propose (and optionally accept) a mapping;
//                                   the "map a new expansion in a few clicks" and
//                                   "create a canonical record from a proposal" entry point
//                                   until the scheduled matcher lands.
//
// Reads require catalog.view; writes require catalog.manage.
// ---------------------------------------------------------------------------

const REVIEW_INTENTS = new Set(["accept", "reject", "revoke"]);

type ReviewIntent = "accept" | "reject" | "revoke";

export type ProviderScopeMappingReviewInput = Readonly<{
  intent: ReviewIntent;
  mappingIds: readonly string[];
  reason?: string | null;
  /** With `accept`: leave a mapping that was rejected or revoked meanwhile as it is. */
  waitingOnly?: boolean;
}>;

export class ProviderScopeMappingReviewInputError extends Error {
  constructor(
    readonly code:
      | "provider_scope_mapping_invalid_intent"
      | "provider_scope_mapping_no_candidates"
      | "provider_scope_mapping_reason_required",
  ) {
    super(code);
    this.name = "ProviderScopeMappingReviewInputError";
  }
}

function isReviewIntent(value: string): value is ReviewIntent {
  return REVIEW_INTENTS.has(value);
}

function parseMappingIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0))];
}

export function parseProviderScopeMappingReviewInput(
  body: Readonly<Record<string, unknown>>,
): ProviderScopeMappingReviewInput {
  const intent = String(body.intent ?? "").trim();
  if (!isReviewIntent(intent)) throw new ProviderScopeMappingReviewInputError("provider_scope_mapping_invalid_intent");
  const mappingIds = parseMappingIds(body.mappingIds);
  if (mappingIds.length === 0) throw new ProviderScopeMappingReviewInputError("provider_scope_mapping_no_candidates");
  const reason = String(body.reason ?? "").trim();
  if ((intent === "reject" || intent === "revoke") && !reason) {
    throw new ProviderScopeMappingReviewInputError("provider_scope_mapping_reason_required");
  }
  const { waitingOnly = false } = body;
  if (typeof waitingOnly !== "boolean") throw new CatalogDomainError("waitingOnly must be true or false.");
  return { intent, mappingIds, reason, ...(waitingOnly ? { waitingOnly } : {}) };
}

/** Applies an already parsed review input; HTTP and MCP callers own boundary parsing. */
export async function reviewProviderScopeMappings(
  services: ProviderScopeMappingServices,
  input: ProviderScopeMappingReviewInput,
  context: Parameters<ProviderScopeMappingServices["commandHandler"]>[0]["context"],
) {
  const reason = input.reason?.trim() ?? "";
  const actor = context.audit.performedByUserId;
  const applied: Array<{ mappingId: string; reviewStatus: string | null; version: number }> = [];
  for (const mappingId of input.mappingIds) {
    const result = await services.commandHandler({
      streamId: `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}${mappingId}`,
      command: reviewCommand(input, actor, reason),
      context,
    });
    applied.push({ mappingId, reviewStatus: result.state.reviewStatus, version: result.version });
  }
  return { intent: input.intent, applied, count: applied.length };
}

export async function proposeProviderScopeMapping(
  services: ProviderScopeMappingServices,
  body: Readonly<Record<string, unknown>>,
  context: Parameters<ProviderScopeMappingServices["commandHandler"]>[0]["context"],
) {
  const scopeRecordId = String(body.scopeRecordId ?? "").trim();
  const providerKey = String(body.providerKey ?? "").trim();
  const unitKey = String(body.unitKey ?? "").trim();
  const coordinates = isRecord(body.coordinates) ? body.coordinates : {};
  const disposition = body.disposition === "no-equivalent" ? "no-equivalent" : null;
  const dispositionReason = typeof body.dispositionReason === "string" ? body.dispositionReason.trim() : null;
  const { autoAccept = false } = body;
  if (typeof autoAccept !== "boolean" && autoAccept !== null) {
    throw new CatalogDomainError("autoAccept must be true or false.");
  }
  if (!scopeRecordId || !providerKey || !unitKey) throw new Error("provider_scope_mapping_missing_fields");
  const actor = context.audit.performedByUserId;
  const candidate = buildProviderScopeMappingCandidate({
    scopeRecordId,
    providerKey,
    unitKey,
    coordinates: {
      productLineId: stringOrNull(coordinates.productLineId),
      seriesId: stringOrNull(coordinates.seriesId),
      setId: stringOrNull(coordinates.setId),
      setName: stringOrNull(coordinates.setName),
    },
    confidence: normalizeManualConfidence(body.confidence),
    reviewStatus: "proposed",
    provenance: { source: "operator-manual-mapping" },
    disposition,
    dispositionReason,
  });
  const result = await services.commandHandler({
    streamId: `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}${candidate.mappingId}`,
    command: {
      type: "CorrectProviderScopeMapping",
      candidate,
      actor,
      accept: autoAccept === true,
      reason: typeof body.reason === "string" ? body.reason : null,
    },
    context,
  });
  const replaced =
    result.version > result.newEvents.length &&
    result.newEvents.some((event) => event.type === "catalog.provider-scope-mapping.proposed");
  return {
    mappingId: candidate.mappingId,
    reviewStatus: result.state.reviewStatus,
    version: result.version,
    changed: result.newEvents.length > 0,
    replaced,
    /** Items of the set that hold a product id of this provider. A replaced mapping leaves them as they are. */
    itemsWithProductId: replaced ? await services.countItemsWithProductId(scopeRecordId, candidate.providerKey) : 0,
  };
}

export function providerScopeMappingRoutes(services: ProviderScopeMappingServices) {
  const app = new Hono<CatalogAuthoringEnv>();

  app.get("/inbox", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-read");
    if (permissionError) {
      return permissionError;
    }

    const inbox = await services.getUnmappedScopeInbox(unmappedScopeInboxParams(c.req.query()));
    return c.json(inbox);
  });

  app.get("/coverage/:scopeRecordId", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-read");
    if (permissionError) {
      return permissionError;
    }

    const matrix = await services.getScopeCoverageMatrix(c.req.param("scopeRecordId"));
    if (!matrix) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("catalog.features.providerScopeMapping.api.route.scope.record.not.found"),
          },
        },
        404,
      );
    }
    return c.json(matrix);
  });

  app.post("/commands", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-review");
    if (permissionError) {
      return permissionError;
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      intent?: unknown;
      mappingIds?: unknown;
      reason?: unknown;
    };
    let input: ProviderScopeMappingReviewInput;
    try {
      input = parseProviderScopeMappingReviewInput(body);
    } catch (error) {
      if (error instanceof CatalogDomainError) throw error;
      const code =
        error instanceof ProviderScopeMappingReviewInputError ? error.code : "provider_scope_mapping_invalid_intent";
      const message =
        code === "provider_scope_mapping_invalid_intent"
          ? t("catalog.features.providerScopeMapping.api.route.invalid.intent")
          : code === "provider_scope_mapping_no_candidates"
            ? t("catalog.features.providerScopeMapping.api.route.no.candidates")
            : t("catalog.features.providerScopeMapping.api.route.reason.required");
      return c.json(
        {
          error: {
            code,
            message,
          },
        },
        400,
      );
    }

    return c.json(await reviewProviderScopeMappings(services, input, c.get("context")));
  });

  app.post("/propose", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "source-observation-review");
    if (permissionError) {
      return permissionError;
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      scopeRecordId?: unknown;
      providerKey?: unknown;
      unitKey?: unknown;
      coordinates?: unknown;
      disposition?: unknown;
      dispositionReason?: unknown;
      confidence?: unknown;
      autoAccept?: unknown;
      reason?: unknown;
    };

    if (
      !String(body.scopeRecordId ?? "").trim() ||
      !String(body.providerKey ?? "").trim() ||
      !String(body.unitKey ?? "").trim()
    ) {
      return c.json(
        {
          error: {
            code: "provider_scope_mapping_missing_fields",
            message: t("catalog.features.providerScopeMapping.api.route.missing.fields"),
          },
        },
        400,
      );
    }

    if (body.disposition === "no-equivalent" && !String(body.dispositionReason ?? "").trim()) {
      return c.json(
        {
          error: {
            code: "provider_scope_mapping_reason_required",
            message: t("catalog.features.providerScopeMapping.api.route.reason.required"),
          },
        },
        400,
      );
    }

    return c.json(await proposeProviderScopeMapping(services, body, c.get("context")), 201);
  });

  return app;
}

export function unmappedScopeInboxParams(record: Readonly<Record<string, unknown>>) {
  const limit = Number(record.limit) || undefined;
  const requestedProductDomain = typeof record.productDomain === "string" ? record.productDomain.trim() : undefined;
  const productDomain = catalogScopeProductDomains.includes(requestedProductDomain as CatalogScopeProductDomain)
    ? (requestedProductDomain as CatalogScopeProductDomain)
    : undefined;
  return { limit, ...(productDomain ? { productDomain } : {}) };
}

function reviewCommand(
  { intent, waitingOnly }: Pick<ProviderScopeMappingReviewInput, "intent" | "waitingOnly">,
  actor: string,
  reason: string,
) {
  switch (intent) {
    case "accept":
      return {
        type: "AcceptProviderScopeMapping",
        actor,
        reason: reason || null,
        ...(waitingOnly ? { waitingOnly } : {}),
      } as const;
    case "reject":
      return { type: "RejectProviderScopeMapping", actor, reason } as const;
    case "revoke":
      return { type: "RevokeProviderScopeMapping", actor, reason } as const;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
