import { t } from "../../ui/localization/translator";
import { createDurableJobEventStream } from "@chase-sets/platform-runtime/durable-job-events";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { Context } from "hono";
import type { CatalogAuthoringEnv } from "../../../../support/authoring-support/api";
import type { SourceObservationFilterScope } from "../../read-model/queries";
import type { SourceObservationPromotionConfirmation } from "../promotion/promotion-preview-token";
import { normalizeIntegrationJobScope } from "../source-observation-job-serialization";
import type {
  BulkReviewJobServices,
  IntegrationJobServices,
  SourceObservationIntegrationJobScope,
  SourceObservationReapplyProfileMode,
} from "../runtime";
import type { CatalogSyncScope, CatalogSyncScopeReferenceKind } from "../providers/catalog-sync-scope-planner";

export function parsePromotionScope(input: unknown): SourceObservationFilterScope {
  if (!input || typeof input !== "object") {
    return {};
  }

  const record = input as Record<string, unknown>;
  const productLineId = stringField(record.productLineId);
  const seriesId = stringField(record.seriesId);
  const expansionId = stringField(record.expansionId);
  const setId = expansionId ?? stringField(record.setId);

  return {
    search: stringField(record.search),
    status: stringField(record.status),
    provider: stringField(record.provider) ?? stringField(record.source),
    language: stringField(record.language),
    ...(productLineId ? { productLineId } : {}),
    ...(seriesId ? { seriesId } : {}),
    ...(expansionId ? { expansionId } : {}),
    setId,
  };
}

/**
 * The review page a promotion preview or execution names (`confirmation`): its
 * unit, import scope, profile version and page scope. A missing field is null,
 * so a request that names no page confirms only a preview that named none.
 */
export function parsePromotionConfirmation(input: unknown): SourceObservationPromotionConfirmation {
  const record = isRecord(input) ? input : {};
  const text = (value: unknown) => stringField(value)?.trim() || null;

  return {
    unitKey: text(record.unitKey),
    importScope: text(record.importScope),
    profileVersion: text(record.profileVersion),
    scope: parsePromotionScope(record.scope),
  };
}

export function parseIntegrationJobScope(input: unknown): SourceObservationIntegrationJobScope {
  if (!input || typeof input !== "object") {
    return {};
  }

  const record = input as Record<string, unknown>;
  const provider = stringField(record.provider) ?? stringField(record.source);
  const profileKey = stringField(record.profileKey);
  const ingestionUnitKey = stringField(record.ingestionUnitKey) ?? stringField(record.unitKey);
  const language = stringField(record.language) ?? stringField(record.languageCode);
  const productLineId = stringField(record.productLineId) ?? stringField(record.categoryId);
  const seriesId = stringField(record.seriesId);
  const setId = stringField(record.expansionId) ?? stringField(record.setId);
  const setName = stringField(record.setName) ?? stringField(record.cleanSetName) ?? stringField(record.expansionName);
  // Every provider's product coordinate reaches the runtime, which refuses one its
  // active profile cannot import on its own.
  const productId = stringField(record.productId);
  const scope = {
    ...(provider ? { provider } : {}),
    ...(profileKey ? { profileKey } : {}),
    ...(ingestionUnitKey ? { ingestionUnitKey } : {}),
    ...(language ? { language } : {}),
    ...(productLineId ? { productLineId } : {}),
    ...(seriesId ? { seriesId } : {}),
    ...(setId ? { setId } : {}),
    ...(setName ? { setName } : {}),
    ...(productId ? { productId } : {}),
  };

  if (provider?.toLowerCase() !== "tcgplayer") {
    return scope;
  }

  const tcgplayerProductLineId = productLineId ?? stringField(record.seriesId);
  const tcgplayerSetName = setName ?? stringField(record.setId);
  const tcgplayerProductId = productId ?? stringField(record.tcgplayerProductId);

  return {
    ...scope,
    ...(tcgplayerProductLineId ? { productLineId: tcgplayerProductLineId } : {}),
    ...(tcgplayerSetName ? { setName: tcgplayerSetName } : {}),
    ...(tcgplayerProductId ? { productId: tcgplayerProductId } : {}),
  };
}

// A scope reapply's body: the observations it reapplies, and the profile unit whose
// active version reapplies them. A provider with several active units needs the unit.
export function parseReapplyIntegrationScope(input: unknown): SourceObservationIntegrationJobScope {
  const scope = promotionScopeToIntegrationScope(parsePromotionScope(input));
  if (!isRecord(input)) {
    return scope;
  }

  const profileKey = stringField(input.profileKey);
  const ingestionUnitKey = stringField(input.ingestionUnitKey) ?? stringField(input.unitKey);
  return {
    ...scope,
    ...(profileKey ? { profileKey } : {}),
    ...(ingestionUnitKey ? { ingestionUnitKey } : {}),
  };
}

/**
 * Whether a reapply scope says which observations it is about. A profile or unit alone only says how
 * they are read, so it would leave every promoted observation in.
 */
export function namesReapplyObservations(scope: SourceObservationIntegrationJobScope): boolean {
  const { provider, language, productLineId, seriesId, setId } = normalizeIntegrationJobScope(scope);
  return [provider, language, productLineId, seriesId, setId].some((value) => value !== undefined);
}

export function parseCatalogSyncScope(input: unknown): CatalogSyncScope {
  if (!isRecord(input)) {
    throw new Error("Catalog sync scope is required.");
  }

  const reference = isRecord(input.reference) ? input.reference : {};
  const referenceKind = parseCatalogSyncScopeReferenceKind(reference.kind);
  const scopeRecordId = stringField(reference.scopeRecordId)?.trim();
  if (!scopeRecordId) {
    throw new Error("Catalog sync scope reference.scopeRecordId is required.");
  }
  const providerParticipation = isRecord(input.providerParticipation)
    ? {
        requiredUnitKeys: stringArrayField(input.providerParticipation.requiredUnitKeys),
        selectedUnitKeys: stringArrayField(input.providerParticipation.selectedUnitKeys),
        excludedUnitKeys: stringArrayField(input.providerParticipation.excludedUnitKeys),
      }
    : null;

  return {
    scopeVersion: "catalog-sync-scope-v2",
    productDomain: stringField(input.productDomain) ?? "",
    productForm: stringField(input.productForm),
    languageCode: stringField(input.languageCode) ?? stringField(input.language),
    reference: {
      kind: referenceKind,
      scopeRecordId,
    },
    providerParticipation,
  };
}

export function promotionScopeToIntegrationScope(
  scope: SourceObservationFilterScope,
): SourceObservationIntegrationJobScope {
  return {
    provider: scope.provider,
    language: scope.language,
    productLineId: scope.productLineId,
    seriesId: scope.seriesId,
    setId: scope.expansionId ?? scope.setId,
  };
}

export function isIntegrationJobValidationError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.message.includes("does not support background import") ||
      error.message.includes("No active Catalog source observation import provider is configured") ||
      error.message.includes("multiple active profile units") ||
      error.message.includes("does not support Catalog Item promotion") ||
      error.message.includes("import requires") ||
      error.message.includes("import planning requires"))
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readJsonObject(c: Context<CatalogAuthoringEnv>): Promise<Record<string, unknown> | Response> {
  try {
    const body = (await c.req.json()) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: {
            code: "invalid_json_body",
            message: t("catalog.features.sourceObservations.api.route.profile.review.invalid.json.object"),
          },
        },
        400,
      );
    }
    return body as Record<string, unknown>;
  } catch {
    return c.json(
      {
        error: {
          code: "invalid_json_body",
          message: t("catalog.features.sourceObservations.api.route.profile.review.invalid.json.valid.object"),
        },
      },
      400,
    );
  }
}

export function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringArrayField(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [];
}

function parseCatalogSyncScopeReferenceKind(value: unknown): CatalogSyncScopeReferenceKind {
  if (
    value === "product-line" ||
    value === "series" ||
    value === "expansion" ||
    value === "set" ||
    value === "catalog-item"
  ) {
    return value;
  }

  throw new Error("Catalog sync scope reference.kind must be product-line, series, expansion, set, or catalog-item.");
}

export function toJsonValue(value: unknown): JsonValue {
  return value === undefined ? null : (value as JsonValue);
}

export function authoringAuditFromContext(context: CatalogAuthoringEnv["Variables"]["context"]) {
  const now = new Date().toISOString();
  return {
    createdAt: now,
    createdByUserId: context.audit.performedByUserId,
    createdForAccountId: context.audit.forAccountId,
    updatedAt: now,
    updatedByUserId: context.audit.performedByUserId,
    updatedForAccountId: context.audit.forAccountId,
  };
}

export function parseObservationIds(input: unknown): string[] {
  return Array.isArray(input)
    ? [...new Set(input.map((observationId: unknown) => String(observationId).trim()).filter(Boolean))]
    : [];
}

/**
 * The explicit promote-as-draft review choice. Only a literal boolean `true`
 * counts; omission, strings, and every other value fail closed to false.
 */
export function parsePromoteAsDraft(input: unknown): boolean {
  return input === true;
}

/** Optional observation-id cursor for the bounded preview validation page. */
export function parseValidationAfter(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

export function parseReapplyProfileMode(input: unknown): SourceObservationReapplyProfileMode | null {
  return input === "current-active-profile" || input === "original-source-profile" ? input : null;
}

export function streamBulkJobEvents(
  services: BulkReviewJobServices,
  jobId: string,
  request: Request,
  context: CatalogAuthoringEnv["Variables"]["context"],
) {
  return createDurableJobEventStream({
    request,
    signal: request.signal,
    streamLimitKey: sourceObservationStreamLimitKey(context),
    loadEvents: async (afterSequence) =>
      (await services.listBulkReviewJobEvents(jobId, afterSequence)).map((event) => ({
        sequence: event.sequence,
        eventName: event.eventName,
        data: event.job,
      })),
    loadCurrentSnapshot: () => services.getBulkReviewJob(jobId, context),
    waitForEvents: (_afterSequence, signal) => services.waitForBulkReviewJobEvents(jobId, signal),
    isTerminal: (event) => event.data.status === "completed" || event.data.status === "failed",
    isTerminalSnapshot: (snapshot) => snapshot.status === "completed" || snapshot.status === "failed",
  });
}

export function streamIntegrationJobEvents(
  services: IntegrationJobServices,
  jobId: string,
  request: Request,
  context: CatalogAuthoringEnv["Variables"]["context"],
) {
  return createDurableJobEventStream({
    request,
    signal: request.signal,
    streamLimitKey: sourceObservationStreamLimitKey(context),
    loadEvents: async (afterSequence) =>
      (await services.listIntegrationJobEvents(jobId, afterSequence)).map((event) => ({
        sequence: event.sequence,
        eventName: event.eventName,
        data: event.job,
      })),
    loadCurrentSnapshot: () => services.getIntegrationJob(jobId, context),
    waitForEvents: (_afterSequence, signal) => services.waitForIntegrationJobEvents(jobId, signal),
    isTerminal: (event) => event.data.status === "completed" || event.data.status === "failed",
    isTerminalSnapshot: (snapshot) => snapshot.status === "completed" || snapshot.status === "failed",
  });
}

function sourceObservationStreamLimitKey(context: CatalogAuthoringEnv["Variables"]["context"]) {
  return `account:${context.audit.forAccountId}:user:${context.audit.performedByUserId}`;
}
