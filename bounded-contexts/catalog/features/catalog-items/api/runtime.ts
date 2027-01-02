import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { AggregateRepository } from "@chase-sets/event-core/aggregate-repository";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withDraftArchiveCheck } from "../../../support/authoring-support/draft-archive";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import {
  CatalogDomainError,
  normalizeLocaleCode,
  normalizeLocalizedTextMap,
  resolveLocalizedTextMap,
} from "../../../support/runtime-support/common";
import { withCatalogAdminRealtimeInvalidation } from "../../../support/projection-support/realtime-invalidation";
import type { BlueprintId, CategoryId } from "../../../ids";
import { canExtendBlueprint } from "../../blueprints/api/extensions";
import { keepsMeasureCoverage } from "../../product-measures/read-model/queries";
import {
  createBulkLifecycleOperations,
  type BulkLifecycleOperations,
  type BulkLifecycleExecutionOptions,
  type BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import {
  asArray,
  asStringArray,
  type FieldRule,
  type FieldValue,
} from "../../../support/projection-support/read-model-support";
import {
  type CatalogItemState,
  type CatalogItemCommand,
  type CatalogItemEvent,
  type CatalogItemPublicationDisplayIdentityEvidence,
  type CatalogItemPublicationReadiness,
  initialCatalogItemState,
  incompatibleBlueprint,
  decideCatalogItem,
  evolveCatalogItem,
} from "../domain/domain";
import {
  getCatalogItemByGtin,
  getCatalogItemDetail,
  getCatalogItemPublicationBlueprint,
  loadCatalogItemPublicationIdentityRows,
  listCatalogItemsForBulkEdit,
  listCatalogItemBulkRows,
  listCatalogItemIds,
  listCatalogItemIdsForBulkPublishFilter,
  listCatalogItems,
  listCatalogItemsForBulkPublish,
  type CatalogItemGtinLookupRow,
  type CatalogItemListParams,
  type BulkEditCatalogItemRow,
  type BulkPublishCatalogItemRow,
  type CatalogItemDetailRow,
  type CatalogItemPublicationIdentityRow,
} from "../read-model/queries";
import {
  buildCatalogAdminCatalogItemProjectionHandlers,
  refreshCatalogAdminCatalogItemPages,
} from "../read-model/admin-projection";
import { buildCatalogItemProjectionHandlers } from "../read-model/projection";
import {
  getCatalogItemDisplayIdentityRecomputeHealth,
  processCatalogItemDisplayIdentityRecomputeBatch,
  purgeCompletedCatalogItemDisplayIdentityRecomputeWork,
  type DisplayIdentityRecomputeBatchResult,
  type DisplayIdentityRecomputeHealth,
  type DisplayIdentityRecomputeRetentionOptions,
} from "../read-model/display-identity-recompute";
import {
  resolveAndPersistCatalogItemDisplayIdentity,
  resolveCatalogItemDisplayIdentities,
  type ResolvedDisplayIdentity,
} from "../read-model/display-identity";
import type {
  DetachPromotionTargetReference,
  DetachPromotionTargetReferencesResult,
} from "../../source-observations/api/promotion/promotion-target-exclusion";

export type BulkPublishSelection =
  | Readonly<{ mode: "ids"; ids: readonly string[] }>
  | Readonly<{ mode: "filter"; query: CatalogItemListParams }>;

export type BulkPublishCandidateStatus = "ready" | "blocked" | "published" | "failed" | "skipped";

export type BulkPublishCandidate = Readonly<{
  catalog_item_id: string;
  title: string;
  subtitle: string | null;
  status: string;
  blueprint_id: string | null;
  blueprint_name: string | null;
  source_providers: readonly string[];
  outcome: BulkPublishCandidateStatus;
  reason: string | null;
  reason_code: CatalogItemPublicationReasonCode | null;
  retryable: boolean;
  display_identity_readiness: CatalogItemPublicationReadiness;
  missing_tokens: readonly string[];
  required_field_ids: readonly string[];
}>;

export type CatalogItemPublicationReasonCode =
  | "display-identity-degraded"
  | "display-identity-unavailable"
  | "display-identity-outdated"
  | "publication-precondition";

export type CatalogItemPublicationReadinessDto = Readonly<{
  status: CatalogItemPublicationReadiness;
  reason_code: Exclude<CatalogItemPublicationReasonCode, "publication-precondition"> | null;
  missing_tokens: readonly string[];
  retryable: boolean;
}>;

/** What a draft still needs before its display identity matters. */
export type CatalogItemPublicationPreconditionDto = Readonly<{
  code: "blueprint-missing" | "blueprint-inactive" | "fields-missing";
  missing_fields: readonly Readonly<{ field_id: string; name: string }>[];
}>;

export type CatalogItemDetailWithPublicationReadiness = CatalogItemDetailRow &
  Readonly<{
    display_identity_publication: CatalogItemPublicationReadinessDto &
      Readonly<{ precondition: CatalogItemPublicationPreconditionDto | null }>;
  }>;

export class CatalogItemPublicationError extends CatalogDomainError {
  public readonly code: Exclude<CatalogItemPublicationReasonCode, "publication-precondition">;
  public readonly readiness: Exclude<CatalogItemPublicationReadiness, "current-resolved">;
  public readonly missingTokens: readonly string[];

  public constructor(
    readiness: Exclude<CatalogItemPublicationReadiness, "current-resolved">,
    missingTokens: readonly string[] = [],
  ) {
    const code =
      readiness === "degraded"
        ? "display-identity-degraded"
        : readiness === "outdated"
          ? "display-identity-outdated"
          : "display-identity-unavailable";
    super(publicationReadinessMessage(readiness, missingTokens));
    this.name = "CatalogItemPublicationError";
    this.code = code;
    this.readiness = readiness;
    this.missingTokens = missingTokens;
  }
}

export class CatalogItemPublicationPreconditionError extends CatalogDomainError {
  public readonly code = "publication-precondition" as const;
  public readonly missingFieldIds: readonly string[];

  public constructor(message: string, missingFieldIds: readonly string[] = []) {
    super(message);
    this.name = "CatalogItemPublicationPreconditionError";
    this.missingFieldIds = missingFieldIds;
  }
}

export type BulkPublishPreview = Readonly<{
  mode: BulkPublishSelection["mode"];
  item_ids: readonly string[];
  total: number;
  ready_count: number;
  blocked_count: number;
  candidates: readonly BulkPublishCandidate[];
}>;

export type BulkPublishResult = Readonly<{
  item_ids: readonly string[];
  total: number;
  published_count: number;
  failed_count: number;
  skipped_count: number;
  candidates: readonly BulkPublishCandidate[];
}>;

export type BulkEditCatalogItemAction =
  | "assignBlueprint"
  | "assignCategory"
  | "removeCategory"
  | "setTags"
  | "mergeTags"
  | "clearTags";

export type BulkEditCatalogItemOperation =
  | Readonly<{ action: "assignBlueprint"; blueprintId: string }>
  | Readonly<{ action: "assignCategory"; categoryId: string }>
  | Readonly<{ action: "removeCategory"; categoryId: string }>
  | Readonly<{ action: "setTags"; tags: readonly string[] }>
  | Readonly<{ action: "mergeTags"; tags: readonly string[] }>
  | Readonly<{ action: "clearTags" }>;

export type BulkEditCatalogItemCandidateOutcome = "ready" | "blocked" | "succeeded" | "skipped" | "failed";

export type BulkEditCatalogItemCandidate = Readonly<{
  catalog_item_id: string;
  title: string;
  status: string;
  blueprint_id: string | null;
  category_ids: readonly string[];
  tags: readonly string[];
  outcome: BulkEditCatalogItemCandidateOutcome;
  reason: string | null;
}>;

export type BulkEditCatalogItemPreview = Readonly<{
  mode: BulkSelection<CatalogItemListParams>["mode"];
  action: BulkEditCatalogItemAction;
  warning?: string;
  item_ids: readonly string[];
  total: number;
  ready_count: number;
  blocked_count: number;
  candidates: readonly BulkEditCatalogItemCandidate[];
}>;

export type BulkEditCatalogItemResult = Readonly<{
  action: BulkEditCatalogItemAction;
  item_ids: readonly string[];
  total: number;
  succeeded_count: number;
  skipped_count: number;
  failed_count: number;
  candidates: readonly BulkEditCatalogItemCandidate[];
}>;

export type BulkRemoveDraftCandidateOutcome = "ready" | "blocked" | "succeeded" | "skipped" | "failed";
export type BulkRemoveDraftCandidate = Readonly<{
  catalog_item_id: string;
  title: string;
  status: string;
  outcome: BulkRemoveDraftCandidateOutcome;
  reason: string | null;
}>;
export type BulkRemoveDraftPreview = Readonly<{
  mode: BulkSelection<CatalogItemListParams>["mode"];
  item_ids: readonly string[];
  total: number;
  ready_count: number;
  blocked_count: number;
  candidates: readonly BulkRemoveDraftCandidate[];
}>;
export type BulkRemoveDraftResult = Readonly<{
  item_ids: readonly string[];
  total: number;
  succeeded_count: number;
  skipped_count: number;
  failed_count: number;
  candidates: readonly BulkRemoveDraftCandidate[];
}>;

export type CatalogItemServices = Readonly<{
  commandHandler: CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent>;
  detachPromotionTargetReferences: (input: {
    itemId: string;
    references: readonly DetachPromotionTargetReference[];
    context: EventStoreContext;
  }) => Promise<DetachPromotionTargetReferencesResult>;
  listCatalogItems: (params?: Parameters<typeof listCatalogItems>[1]) => ReturnType<typeof listCatalogItems>;
  getCatalogItemDetail: (itemId: string) => Promise<CatalogItemDetailWithPublicationReadiness | null>;
  getCatalogItemByGtin: (gtin: string) => Promise<CatalogItemGtinLookupRow | null>;
  previewBulkPublish: (selection: BulkPublishSelection) => Promise<BulkPublishPreview>;
  publishBulk: (
    itemIds: readonly string[],
    context: EventStoreContext,
    options?: BulkLifecycleExecutionOptions,
  ) => Promise<BulkPublishResult>;
  previewBulkEdit: (
    selection: BulkSelection<CatalogItemListParams>,
    operation: BulkEditCatalogItemOperation,
  ) => Promise<BulkEditCatalogItemPreview>;
  editBulk: (
    selection: BulkSelection<CatalogItemListParams>,
    operation: BulkEditCatalogItemOperation,
    context: EventStoreContext,
    options?: BulkLifecycleExecutionOptions,
  ) => Promise<BulkEditCatalogItemResult>;
  previewBulkRemoveDrafts: (selection: BulkSelection<CatalogItemListParams>) => Promise<BulkRemoveDraftPreview>;
  removeDraftsBulk: (
    itemIds: readonly string[],
    context: EventStoreContext,
    options?: BulkLifecycleExecutionOptions,
  ) => Promise<BulkRemoveDraftResult>;
  processDisplayIdentityRecomputeBatch: (
    context: EventStoreContext,
    options?: Readonly<{ limit?: number; maxDurationMs?: number; sourcesAreCurrent?: () => Promise<boolean> }>,
  ) => Promise<DisplayIdentityRecomputeBatchResult>;
  getDisplayIdentityRecomputeHealth: () => Promise<DisplayIdentityRecomputeHealth>;
  purgeCompletedDisplayIdentityRecomputeWork: (options?: DisplayIdentityRecomputeRetentionOptions) => Promise<number>;
  bulkLifecycle: BulkLifecycleOperations<CatalogItemListParams, CatalogItemCommand, CatalogItemState, CatalogItemEvent>;
  projectors: readonly ProjectionHandlerSet[];
}>;

// The attention queue names the fields a draft lacks with the check that publishing uses.
export { fieldName as catalogItemPublicationFieldName, publicationPreconditionForRow };

export function createCatalogItemRuntime(deps: CatalogRuntimeDeps): CatalogItemServices {
  const aggregateRuntime = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<CatalogItemEvent>(),
    initialState: () => initialCatalogItemState,
    evolve: evolveCatalogItem,
    decide: decideCatalogItem,
  });
  const commandHandler = createCatalogItemCommandHandler(
    deps,
    aggregateRuntime.repository,
    withDraftArchiveCheck({ ...aggregateRuntime, db: deps.db, kind: "item", archive: "ArchiveCatalogItem" }),
  );
  const detachPromotionTargetReferences = async (input: {
    itemId: string;
    references: readonly DetachPromotionTargetReference[];
    context: EventStoreContext;
  }) => {
    if (!deps.promotionTargetExclusion) throw new Error("promotion-target-exclusion-required");
    return deps.promotionTargetExclusion.detach(input);
  };

  const projectors = [
    createProjectionHandlerSet({
      projectionName: "catalog-item-projection",
      handlers: buildCatalogItemProjectionHandlers(deps.db),
    }),
    createProjectionHandlerSet({
      projectionName: "catalog-admin-catalog-item-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildCatalogAdminCatalogItemProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-admin-catalog-item-projection",
        surface: "catalog-items",
      }),
    }),
  ];
  const bulkLifecycle = createBulkLifecycleOperations<
    CatalogItemListParams,
    CatalogItemCommand,
    CatalogItemState,
    CatalogItemEvent
  >({
    actions: [
      {
        action: "archive",
        readyStatus: "active",
        command: { type: "ArchiveCatalogItem" },
        streamId: (id) => `catalog.item-${id}`,
        blockedReason: (status) => `Only active Catalog Items can be archived in bulk. Current status: ${status}.`,
      },
    ],
    commandHandler,
    resolveIds: (selection: BulkSelection<CatalogItemListParams>) =>
      selection.mode === "ids" ? Promise.resolve(selection.ids) : listCatalogItemIds(deps.db, selection.query),
    loadRows: (ids) => listCatalogItemBulkRows(deps.db, ids),
  });

  return {
    commandHandler,
    detachPromotionTargetReferences,
    listCatalogItems: (params) => listCatalogItems(deps.db, params),
    getCatalogItemDetail: (itemId) => getCatalogItemDetailWithReadiness(deps, itemId),
    getCatalogItemByGtin: (gtin) => getCatalogItemByGtin(deps.db, gtin),
    previewBulkPublish: async (selection) => previewBulkPublish(deps, selection),
    publishBulk: async (itemIds, context, options) => publishBulk(deps, commandHandler, itemIds, context, options),
    previewBulkEdit: async (selection, operation) => previewBulkEdit(deps, selection, operation),
    editBulk: async (selection, operation, context, options) =>
      editBulk(deps, commandHandler, selection, operation, context, options),
    previewBulkRemoveDrafts: async (selection) => previewBulkRemoveDrafts(deps, selection),
    removeDraftsBulk: async (itemIds, context, options) =>
      removeDraftsBulk(deps, commandHandler, itemIds, context, options),
    processDisplayIdentityRecomputeBatch: async (context, options) =>
      processCatalogItemDisplayIdentityRecomputeBatch(deps.db, commandHandler, context, {
        ...options,
        afterPersist: (itemId) => refreshCatalogAdminCatalogItemPages(deps.db, itemId),
      }),
    getDisplayIdentityRecomputeHealth: async () => getCatalogItemDisplayIdentityRecomputeHealth(deps.db),
    purgeCompletedDisplayIdentityRecomputeWork: async (options) =>
      purgeCompletedCatalogItemDisplayIdentityRecomputeWork(deps.db, options),
    bulkLifecycle,
    projectors,
  };
}

async function moveRefusal(deps: CatalogRuntimeDeps, from: string, to: string): Promise<string | null> {
  if (from === to) return "Catalog Item already uses that blueprint.";
  if (!(await canExtendBlueprint(deps.eventStore, from, to))) return incompatibleBlueprint;
  return (await keepsMeasureCoverage(deps.db, from, to))
    ? null
    : "The new blueprint needs size profiles for every product the current blueprint covers.";
}

function createCatalogItemCommandHandler(
  deps: CatalogRuntimeDeps,
  repository: AggregateRepository<CatalogItemState, CatalogItemEvent>,
  aggregateCommandHandler: CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent>,
): CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent> {
  return async (input) => {
    if (input.command.type === "AssignBlueprintToCatalogItem") {
      const { state, version } = await repository.load(input.streamId);
      const { blueprintId } = input.command;
      let extendsBlueprintId: BlueprintId | undefined;
      if (state.status === "active" && state.blueprintId && !input.command.selectedAsDraft) {
        const reason = await moveRefusal(deps, state.blueprintId, blueprintId);
        if (reason) throw new CatalogDomainError(reason);
        extendsBlueprintId = state.blueprintId;
      }
      return aggregateCommandHandler({
        ...input,
        expectedVersion: input.expectedVersion ?? version,
        command: { type: "AssignBlueprintToCatalogItem", blueprintId, extendsBlueprintId },
      });
    }
    if (input.command.type === "ClearCatalogItemFieldValue" && input.command.requiredFieldIds !== undefined) {
      const { state, version } = await repository.load(input.streamId);
      if (state.status === "active") {
        const blueprint = state.blueprintId && (await getCatalogItemPublicationBlueprint(deps.db, state.blueprintId));
        if (!blueprint) throw new CatalogDomainError("Cannot verify required fields for this active Catalog Item.");
        const requiredFieldIds = requiredFieldIdsFromBlueprint(blueprint.blueprint_field_rules);
        const { fieldId } = input.command;
        return aggregateCommandHandler({
          ...input,
          command: {
            ...input.command,
            requiredFieldIds: requiredFieldIds.includes(fieldId)
              ? [...input.command.requiredFieldIds, fieldId]
              : input.command.requiredFieldIds,
          },
          expectedVersion: input.expectedVersion ?? version,
        });
      }
      // A draft must not become active between this check and the aggregate decision.
      return aggregateCommandHandler({ ...input, expectedVersion: input.expectedVersion ?? version });
    }
    if (input.command.type !== "PublishCatalogItem") {
      return aggregateCommandHandler(input);
    }

    const loaded = await repository.load(input.streamId);
    if (loaded.state.status !== "draft") {
      return aggregateCommandHandler(input);
    }

    const itemId = loaded.state.id;
    if (!itemId) {
      return aggregateCommandHandler(input);
    }

    const blueprintId = loaded.state.blueprintId;
    const blueprint = blueprintId
      ? await getCatalogItemPublicationBlueprint(deps.db, blueprintId).catch(() => undefined)
      : null;
    if (blueprint === undefined) {
      throw new CatalogItemPublicationError("unavailable");
    }
    const precondition = publicationPreconditionForRow({
      status: loaded.state.status,
      blueprint_id: blueprintId,
      blueprint_status: blueprint?.blueprint_status ?? null,
      blueprint_field_rules: blueprint?.blueprint_field_rules ?? null,
      blueprint_field_names: blueprint?.blueprint_field_names ?? null,
      field_values: loaded.state.fieldValues,
    });
    if (precondition) {
      throw new CatalogItemPublicationPreconditionError(precondition.reason, precondition.missingFieldIds);
    }

    const firstRows = await loadCatalogItemPublicationIdentityRows(deps.db, [itemId]).catch(() => new Map());
    const first = firstRows.get(itemId);
    if (!first) {
      throw new CatalogItemPublicationError("unavailable");
    }
    if (!publicationRowMatchesAggregate(first, loaded.state)) {
      throw new CatalogItemPublicationError("outdated");
    }
    let currentFact = first.fact;

    let readiness = await publicationReadinessForRows(deps, firstRows).then((result) => result.get(itemId));
    if (!readiness) {
      throw new CatalogItemPublicationError("unavailable");
    }

    if (readiness.status === "outdated") {
      if (!first.fact) {
        throw new CatalogItemPublicationError("unavailable");
      }
      let refreshed: Awaited<ReturnType<typeof resolveAndPersistCatalogItemDisplayIdentity>>;
      try {
        refreshed = await resolveAndPersistCatalogItemDisplayIdentity(deps.db, first.item, new Date().toISOString(), {
          guardedBy: { item: first.item, fact: first.fact },
        });
      } catch {
        throw new CatalogItemPublicationError("unavailable");
      }
      if (!refreshed.persisted) {
        throw new CatalogItemPublicationError("outdated");
      }

      const finalRows = await loadCatalogItemPublicationIdentityRows(deps.db, [itemId]).catch(() => new Map());
      const finalRow = finalRows.get(itemId);
      if (!finalRow || !publicationRowMatchesAggregate(finalRow, loaded.state)) {
        throw new CatalogItemPublicationError(finalRow ? "outdated" : "unavailable");
      }
      currentFact = finalRow.fact;
      readiness = await publicationReadinessForRows(deps, finalRows).then((result) => result.get(itemId));
    }

    if (!readiness || readiness.status !== "current-resolved" || !readiness.identity || !currentFact) {
      const rejectedStatus = !readiness || readiness.status === "current-resolved" ? "unavailable" : readiness.status;
      throw new CatalogItemPublicationError(rejectedStatus, readiness?.missing_tokens);
    }

    const displayIdentity: CatalogItemPublicationDisplayIdentityEvidence = {
      readiness: "current-resolved",
      catalogItemId: itemId,
      languageCode: loaded.state.languageCode,
      title: loaded.state.title!,
      subtitle: loaded.state.subtitle,
      blueprintId: loaded.state.blueprintId!,
      fieldValues: loaded.state.fieldValues,
      categoryIds: loaded.state.categoryIds,
      resolvedTitle: currentFact.title,
      resolvedSubtitle: currentFact.subtitle,
      displayTemplateKey: currentFact.display_template_key,
      displayTemplateTargetKind: currentFact.display_template_target_kind,
      displayTemplateTargetId: currentFact.display_template_target_id,
      displayIdentityHash: readiness.identity.hash,
      resolvedAt: currentFact.resolved_at,
      resolverVersion: 3,
      resolutionStatus: "resolved",
      missingTokens: [],
    };

    return aggregateCommandHandler({
      ...input,
      command: { ...input.command, displayIdentity },
      expectedVersion:
        input.expectedVersion === undefined || input.expectedVersion === "any" ? loaded.version : input.expectedVersion,
    });
  };
}

type EvaluatedPublicationReadiness = CatalogItemPublicationReadinessDto &
  Readonly<{ identity: ResolvedDisplayIdentity | null }>;

async function getCatalogItemDetailWithReadiness(
  deps: CatalogRuntimeDeps,
  itemId: string,
): Promise<CatalogItemDetailWithPublicationReadiness | null> {
  const detail = await getCatalogItemDetail(deps.db, itemId);
  if (!detail) {
    return null;
  }

  const rows = await loadCatalogItemPublicationIdentityRows(deps.db, [itemId]).catch(() => new Map());
  const readiness = await publicationReadinessForRows(deps, rows)
    .then((result) => result.get(itemId))
    .catch(() => undefined);
  const item: CatalogItemPublicationIdentityRow["item"] | undefined = rows.get(itemId)?.item;
  const blueprint = item?.blueprint_id
    ? await getCatalogItemPublicationBlueprint(deps.db, item.blueprint_id).catch(() => undefined)
    : null;
  const read = item !== undefined && blueprint !== undefined;

  return {
    ...detail,
    display_identity_publication: {
      ...readinessDto((read && readiness) || unavailableReadiness()),
      precondition:
        read && detail.status === "draft"
          ? preconditionDto({
              status: detail.status,
              blueprint_id: item.blueprint_id,
              blueprint_status: blueprint?.blueprint_status ?? null,
              blueprint_field_rules: blueprint?.blueprint_field_rules ?? null,
              blueprint_field_names: blueprint?.blueprint_field_names ?? null,
              field_values: item.field_values,
            })
          : null,
    },
  };
}

function preconditionDto(row: PublicationPreconditionRow): CatalogItemPublicationPreconditionDto | null {
  const precondition = publicationPreconditionForRow(row);
  if (!precondition || precondition.code === "not-draft") {
    return null;
  }
  return {
    code: precondition.code,
    missing_fields: precondition.missingFieldIds.map((fieldId) => ({
      field_id: fieldId,
      name: fieldName(row.blueprint_field_names, fieldId),
    })),
  };
}

async function publicationReadinessForRows(
  deps: CatalogRuntimeDeps,
  rows: ReadonlyMap<string, CatalogItemPublicationIdentityRow>,
): Promise<Map<string, EvaluatedPublicationReadiness>> {
  const validRows = [...rows.values()].filter((row) => factIsWellFormed(row));
  let identities = new Map<string, ResolvedDisplayIdentity>();
  try {
    identities = await resolveCatalogItemDisplayIdentities(
      deps.db,
      validRows.map((row) => row.item),
    );
  } catch {
    return new Map([...rows.keys()].map((itemId) => [itemId, unavailableReadiness()]));
  }

  return new Map(
    [...rows.entries()].map(([itemId, row]) => {
      if (!factIsWellFormed(row)) {
        return [itemId, unavailableReadiness()] as const;
      }
      const identity = identities.get(itemId);
      if (!identity || !displayIdentityFactMatches(row.fact, identity)) {
        return [itemId, outdatedReadiness(identity)] as const;
      }
      if (identity.resolutionStatus === "degraded") {
        return [itemId, degradedReadiness(identity)] as const;
      }
      return [itemId, currentReadiness(identity)] as const;
    }),
  );
}

function publicationRowMatchesAggregate(row: CatalogItemPublicationIdentityRow, state: CatalogItemState): boolean {
  if (!state.id || !state.title || !state.blueprintId) {
    return false;
  }
  const item = row.item;
  if (!item.language_code) {
    return false;
  }
  return (
    item.catalog_item_id === state.id &&
    sameLocale(item.language_code, state.languageCode) &&
    item.title === resolveLocalizedTextMap(state.title) &&
    item.projected_title === item.title &&
    item.subtitle === (state.subtitle ? resolveLocalizedTextMap(state.subtitle) : null) &&
    item.projected_subtitle === item.subtitle &&
    sameJson(item.title_i18n, normalizeLocalizedTextMap(state.title, { requiredEnglish: true })) &&
    sameJson(item.subtitle_i18n, state.subtitle ? normalizeLocalizedTextMap(state.subtitle) : null) &&
    item.blueprint_id === state.blueprintId &&
    Array.isArray(item.field_values) &&
    sameFieldValues(item.field_values, state.fieldValues) &&
    Array.isArray(item.category_ids) &&
    sameStrings(item.category_ids, state.categoryIds)
  );
}

function factIsWellFormed(
  row: CatalogItemPublicationIdentityRow,
): row is CatalogItemPublicationIdentityRow & { fact: NonNullable<CatalogItemPublicationIdentityRow["fact"]> } {
  const fact = row.fact;
  if (!row.item.language_code) {
    return false;
  }
  return Boolean(
    fact &&
    fact.catalog_item_id === row.item.catalog_item_id &&
    sameLocale(fact.language_code, row.item.language_code) &&
    fact.resolver_version === 3 &&
    (fact.resolution_status === "resolved" || fact.resolution_status === "degraded") &&
    normalizedMissingTokens(fact.missing_tokens) !== null,
  );
}

function displayIdentityFactMatches(
  fact: NonNullable<CatalogItemPublicationIdentityRow["fact"]>,
  identity: ResolvedDisplayIdentity,
): boolean {
  const missingTokens = normalizedMissingTokens(fact.missing_tokens);
  return (
    missingTokens !== null &&
    fact.catalog_item_id === identity.catalogItemId &&
    sameLocale(fact.language_code, identity.languageCode) &&
    fact.title === identity.title &&
    fact.subtitle === identity.subtitle &&
    fact.display_template_key === identity.templateKey &&
    fact.display_template_target_kind === identity.templateTargetKind &&
    fact.display_template_target_id === identity.templateTargetId &&
    fact.display_identity_hash === identity.hash &&
    fact.resolver_version === identity.resolverVersion &&
    fact.resolution_status === identity.resolutionStatus &&
    sameStrings(missingTokens, identity.missingTokens)
  );
}

function normalizedMissingTokens(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((token) => typeof token !== "string" || !token.trim())) {
    return null;
  }
  const tokens = value.map((token) => token.trim());
  const normalized = [...new Set(tokens)].sort((left, right) => left.localeCompare(right));
  return arraysEqual(tokens, normalized) ? normalized : null;
}

function currentReadiness(identity: ResolvedDisplayIdentity): EvaluatedPublicationReadiness {
  return { status: "current-resolved", reason_code: null, missing_tokens: [], retryable: false, identity };
}

function degradedReadiness(identity: ResolvedDisplayIdentity): EvaluatedPublicationReadiness {
  return {
    status: "degraded",
    reason_code: "display-identity-degraded",
    missing_tokens: identity.missingTokens,
    retryable: true,
    identity,
  };
}

function unavailableReadiness(): EvaluatedPublicationReadiness {
  return {
    status: "unavailable",
    reason_code: "display-identity-unavailable",
    missing_tokens: [],
    retryable: true,
    identity: null,
  };
}

function outdatedReadiness(identity: ResolvedDisplayIdentity | null = null): EvaluatedPublicationReadiness {
  return {
    status: "outdated",
    reason_code: "display-identity-outdated",
    missing_tokens: [],
    retryable: true,
    identity,
  };
}

function readinessDto(readiness: EvaluatedPublicationReadiness): CatalogItemPublicationReadinessDto {
  return {
    status: readiness.status,
    reason_code: readiness.reason_code,
    missing_tokens: readiness.missing_tokens,
    retryable: readiness.retryable,
  };
}

async function previewBulkPublish(
  deps: CatalogRuntimeDeps,
  selection: BulkPublishSelection,
): Promise<BulkPublishPreview> {
  const itemIds = await resolveBulkPublishItemIds(deps, selection);
  const candidates = await classifyBulkPublishCandidates(deps, itemIds);
  const readyCount = candidates.filter((candidate) => candidate.outcome === "ready").length;

  return {
    mode: selection.mode,
    item_ids: itemIds,
    total: candidates.length,
    ready_count: readyCount,
    blocked_count: candidates.length - readyCount,
    candidates,
  };
}

async function publishBulk(
  deps: CatalogRuntimeDeps,
  commandHandler: CatalogItemServices["commandHandler"],
  itemIds: readonly string[],
  context: EventStoreContext,
  options: BulkLifecycleExecutionOptions = {},
): Promise<BulkPublishResult> {
  const normalizedIds = normalizeRequestedItemIds(itemIds);
  const preview = await classifyBulkPublishCandidates(deps, normalizedIds);
  const results: BulkPublishCandidate[] = [];
  let completed = 0;

  for (const candidate of preview) {
    options.throwIfCancelled?.();
    if (candidate.outcome !== "ready" && candidate.reason_code === "publication-precondition") {
      results.push({ ...candidate, outcome: "skipped" });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.length,
        currentName: candidate.title,
        status: "skipped",
      });
      continue;
    }

    try {
      const result = await commandHandler({
        streamId: `catalog.item-${candidate.catalog_item_id}`,
        command: {
          type: "PublishCatalogItem",
        },
        context,
      });

      results.push({
        ...candidate,
        status: result.state.status,
        outcome: "published",
        reason: null,
        reason_code: null,
        retryable: false,
        display_identity_readiness: "current-resolved",
        missing_tokens: [],
      });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.length,
        currentName: candidate.title,
        status: "succeeded",
      });
    } catch (error) {
      const publicationError = error instanceof CatalogItemPublicationError ? error : null;
      results.push({
        ...candidate,
        outcome: "failed",
        reason:
          publicationError?.message ??
          (error instanceof CatalogDomainError ? error.message : "Catalog Item publication failed."),
        reason_code: publicationError?.code ?? candidate.reason_code,
        retryable: publicationError ? true : candidate.retryable,
        display_identity_readiness: publicationError?.readiness ?? candidate.display_identity_readiness,
        missing_tokens: publicationError?.missingTokens ?? candidate.missing_tokens,
      });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.length,
        currentName: candidate.title,
        status: "failed",
      });
    }
  }

  return {
    item_ids: normalizedIds,
    total: results.length,
    published_count: results.filter((candidate) => candidate.outcome === "published").length,
    failed_count: results.filter((candidate) => candidate.outcome === "failed").length,
    skipped_count: results.filter((candidate) => candidate.outcome === "skipped").length,
    candidates: results,
  };
}

async function resolveBulkPublishItemIds(deps: CatalogRuntimeDeps, selection: BulkPublishSelection): Promise<string[]> {
  if (selection.mode === "ids") {
    return normalizeRequestedItemIds(selection.ids);
  }

  return listCatalogItemIdsForBulkPublishFilter(deps.db, selection.query);
}

function normalizeRequestedItemIds(
  itemIds: readonly string[],
  emptyMessage = "Choose at least one draft Catalog Item to publish.",
): string[] {
  const normalized = Array.from(new Set(itemIds.map((itemId) => itemId.trim()).filter(Boolean)));

  if (normalized.length === 0) {
    throw new CatalogDomainError(emptyMessage);
  }

  return normalized;
}

async function classifyBulkPublishCandidates(
  deps: CatalogRuntimeDeps,
  itemIds: readonly string[],
): Promise<BulkPublishCandidate[]> {
  const rows = await listCatalogItemsForBulkPublish(deps.db, itemIds);
  const publicationRows = await loadCatalogItemPublicationIdentityRows(deps.db, itemIds).catch(() => new Map());
  const readinessById = await publicationReadinessForRows(deps, publicationRows);
  const byId = new Map(rows.map((row) => [row.catalog_item_id, row]));

  return itemIds.map((itemId) => {
    const row = byId.get(itemId);

    if (!row) {
      return {
        catalog_item_id: itemId,
        title: itemId,
        subtitle: null,
        status: "missing",
        blueprint_id: null,
        blueprint_name: null,
        source_providers: [],
        outcome: "blocked",
        reason: "Catalog Item was not found.",
        reason_code: "publication-precondition",
        retryable: false,
        display_identity_readiness: "unavailable",
        missing_tokens: [],
        required_field_ids: [],
      };
    }

    return classifyBulkPublishCandidate(row, readinessById.get(itemId) ?? unavailableReadiness());
  });
}

function classifyBulkPublishCandidate(
  row: BulkPublishCatalogItemRow,
  readiness: EvaluatedPublicationReadiness,
): BulkPublishCandidate {
  const requiredFieldIds = requiredFieldIdsFromBlueprint(row.blueprint_field_rules);
  let reason: string | null = null;
  let reasonCode: CatalogItemPublicationReasonCode | null = null;

  const precondition = publicationPreconditionForRow(row);
  if (precondition) {
    reason = precondition.reason;
    reasonCode = "publication-precondition";
  } else if (readiness.status !== "current-resolved") {
    reason = publicationReadinessMessage(readiness.status, readiness.missing_tokens);
    reasonCode = readiness.reason_code;
  }

  return {
    catalog_item_id: row.catalog_item_id,
    title: row.title,
    subtitle: row.subtitle,
    status: row.status,
    blueprint_id: row.blueprint_id,
    blueprint_name: row.blueprint_name,
    source_providers: asStringArray(row.source_providers),
    outcome: reason ? "blocked" : "ready",
    reason,
    reason_code: reasonCode,
    retryable: Boolean(reason && row.status === "draft"),
    display_identity_readiness: readiness.status,
    missing_tokens: readiness.missing_tokens,
    required_field_ids: requiredFieldIds,
  };
}

type PublicationPreconditionRow = Pick<
  BulkPublishCatalogItemRow,
  "status" | "blueprint_id" | "blueprint_status" | "blueprint_field_rules" | "blueprint_field_names" | "field_values"
>;

function publicationPreconditionForRow(row: PublicationPreconditionRow): Readonly<{
  code: "not-draft" | CatalogItemPublicationPreconditionDto["code"];
  reason: string;
  missingFieldIds: readonly string[];
}> | null {
  const requiredFieldIds = requiredFieldIdsFromBlueprint(row.blueprint_field_rules);
  const populatedFieldIds = new Set(
    asArray<FieldValue>(row.field_values)
      .map((fieldValue) => fieldValue.fieldId)
      .filter(Boolean),
  );
  const missingFieldIds = requiredFieldIds.filter((fieldId) => !populatedFieldIds.has(fieldId));

  if (row.status !== "draft") {
    return { code: "not-draft", reason: "Only draft Catalog Items can be bulk published.", missingFieldIds: [] };
  }
  if (!row.blueprint_id) {
    return {
      code: "blueprint-missing",
      reason: "Catalog Item requires a blueprint before publish.",
      missingFieldIds: [],
    };
  }
  if (row.blueprint_status !== "active") {
    return {
      code: "blueprint-inactive",
      reason: "Catalog Item blueprint must be active before publish.",
      missingFieldIds: [],
    };
  }
  if (missingFieldIds.length > 0) {
    const missingFields = missingFieldIds.map((fieldId) => fieldName(row.blueprint_field_names, fieldId));
    return {
      code: "fields-missing",
      reason: `Missing required field values: ${missingFields.join(", ")}.`,
      missingFieldIds,
    };
  }
  return null;
}

/** What a person calls a field. One that has no name, or is gone, keeps its id. */
function fieldName(names: unknown, fieldId: string): string {
  const name = (names as Readonly<Record<string, unknown>> | null)?.[fieldId];
  return (typeof name === "string" && name.trim()) || `unnamed field (${fieldId})`;
}

function requiredFieldIdsFromBlueprint(fieldRules: unknown): string[] {
  return asArray<FieldRule>(fieldRules)
    .filter((rule) => rule.required && typeof rule.fieldId === "string" && rule.fieldId.length > 0)
    .map((rule) => rule.fieldId);
}

async function previewBulkEdit(
  deps: CatalogRuntimeDeps,
  selection: BulkSelection<CatalogItemListParams>,
  operation: BulkEditCatalogItemOperation,
): Promise<BulkEditCatalogItemPreview> {
  const normalizedOperation = normalizeBulkEditOperation(operation);
  const itemIds = await resolveBulkEditItemIds(deps, selection);
  const candidates = await classifyBulkEditCandidates(deps, itemIds, normalizedOperation);
  const readyCount = candidates.filter((candidate) => candidate.outcome === "ready").length;

  return {
    mode: selection.mode,
    action: normalizedOperation.action,
    ...(normalizedOperation.action === "assignBlueprint" && candidates.some((row) => row.status === "active")
      ? { warning: "You can't undo a blueprint change on a published item." }
      : {}),
    item_ids: itemIds,
    total: candidates.length,
    ready_count: readyCount,
    blocked_count: candidates.length - readyCount,
    candidates,
  };
}

async function previewBulkRemoveDrafts(
  deps: CatalogRuntimeDeps,
  selection: BulkSelection<CatalogItemListParams>,
): Promise<BulkRemoveDraftPreview> {
  const itemIds = normalizeRequestedItemIds(
    selection.mode === "ids" ? selection.ids : await listCatalogItemIds(deps.db, selection.query),
    "Choose at least one Catalog Item to remove.",
  );
  const rows = await listCatalogItemBulkRows(deps.db, itemIds);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const candidates = itemIds.map((itemId): BulkRemoveDraftCandidate => {
    const row = byId.get(itemId);
    if (!row) {
      return {
        catalog_item_id: itemId,
        title: itemId,
        status: "missing",
        outcome: "blocked",
        reason: "Catalog Item was not found.",
      };
    }
    if (row.status !== "draft") {
      return {
        catalog_item_id: row.id,
        title: row.label,
        status: row.status,
        outcome: "blocked",
        reason: "Only draft items can be removed.",
      };
    }
    return { catalog_item_id: row.id, title: row.label, status: row.status, outcome: "ready", reason: null };
  });
  const readyCount = candidates.filter((candidate) => candidate.outcome === "ready").length;
  return {
    mode: selection.mode,
    item_ids: itemIds,
    total: candidates.length,
    ready_count: readyCount,
    blocked_count: candidates.length - readyCount,
    candidates,
  };
}

async function removeDraftsBulk(
  deps: CatalogRuntimeDeps,
  commandHandler: CatalogItemServices["commandHandler"],
  itemIds: readonly string[],
  context: EventStoreContext,
  options: BulkLifecycleExecutionOptions = {},
): Promise<BulkRemoveDraftResult> {
  const preview = await previewBulkRemoveDrafts(deps, { mode: "ids", ids: itemIds });
  const candidates: BulkRemoveDraftCandidate[] = [];
  let completed = 0;
  for (const candidate of preview.candidates) {
    options.throwIfCancelled?.();
    if (candidate.outcome !== "ready") {
      candidates.push({ ...candidate, outcome: "skipped" });
      completed += 1;
      await options.onProgress?.({ completed, total: preview.total, currentName: candidate.title, status: "skipped" });
      continue;
    }
    try {
      await commandHandler({
        streamId: `catalog.item-${candidate.catalog_item_id}`,
        command: { type: "RemoveDraftCatalogItem" },
        context,
      });
      candidates.push({ ...candidate, status: "removed", outcome: "succeeded", reason: null });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.total,
        currentName: candidate.title,
        status: "succeeded",
      });
    } catch (error) {
      candidates.push({
        ...candidate,
        outcome: "failed",
        reason: error instanceof CatalogDomainError ? error.message : "Catalog Item removal failed.",
      });
      completed += 1;
      await options.onProgress?.({ completed, total: preview.total, currentName: candidate.title, status: "failed" });
    }
  }
  return {
    item_ids: preview.item_ids,
    total: candidates.length,
    succeeded_count: candidates.filter((candidate) => candidate.outcome === "succeeded").length,
    skipped_count: candidates.filter((candidate) => candidate.outcome === "skipped").length,
    failed_count: candidates.filter((candidate) => candidate.outcome === "failed").length,
    candidates,
  };
}

async function editBulk(
  deps: CatalogRuntimeDeps,
  commandHandler: CatalogItemServices["commandHandler"],
  selection: BulkSelection<CatalogItemListParams>,
  operation: BulkEditCatalogItemOperation,
  context: EventStoreContext,
  options: BulkLifecycleExecutionOptions = {},
): Promise<BulkEditCatalogItemResult> {
  const normalizedOperation = normalizeBulkEditOperation(operation);
  const itemIds = await resolveBulkEditItemIds(deps, selection);
  const preview = await classifyBulkEditCandidates(deps, itemIds, normalizedOperation);
  const candidates: BulkEditCatalogItemCandidate[] = [];
  let completed = 0;

  for (const candidate of preview) {
    options.throwIfCancelled?.();
    if (candidate.outcome !== "ready") {
      candidates.push({ ...candidate, outcome: "skipped" });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.length,
        currentName: candidate.title,
        status: "skipped",
      });
      continue;
    }

    try {
      const result = await commandHandler({
        streamId: `catalog.item-${candidate.catalog_item_id}`,
        command: commandForBulkEdit(candidate, normalizedOperation),
        context,
      });

      candidates.push({
        ...candidate,
        status: result.state.status,
        blueprint_id: result.state.blueprintId,
        category_ids: result.state.categoryIds,
        tags: result.state.tags,
        outcome: "succeeded",
        reason: null,
      });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.length,
        currentName: candidate.title,
        status: "succeeded",
      });
    } catch (error) {
      candidates.push({
        ...candidate,
        outcome: "failed",
        reason: error instanceof CatalogDomainError ? error.message : "Bulk edit failed.",
      });
      completed += 1;
      await options.onProgress?.({
        completed,
        total: preview.length,
        currentName: candidate.title,
        status: "failed",
      });
    }
  }

  return {
    action: normalizedOperation.action,
    item_ids: itemIds,
    total: candidates.length,
    succeeded_count: candidates.filter((candidate) => candidate.outcome === "succeeded").length,
    skipped_count: candidates.filter((candidate) => candidate.outcome === "skipped").length,
    failed_count: candidates.filter((candidate) => candidate.outcome === "failed").length,
    candidates,
  };
}

async function resolveBulkEditItemIds(
  deps: CatalogRuntimeDeps,
  selection: BulkSelection<CatalogItemListParams>,
): Promise<string[]> {
  const itemIds = selection.mode === "ids" ? selection.ids : await listCatalogItemIds(deps.db, selection.query);

  return normalizeRequestedBulkEditItemIds(itemIds);
}

async function classifyBulkEditCandidates(
  deps: CatalogRuntimeDeps,
  itemIds: readonly string[],
  operation: BulkEditCatalogItemOperation,
): Promise<BulkEditCatalogItemCandidate[]> {
  const rows = await listCatalogItemsForBulkEdit(deps.db, itemIds);
  const byId = new Map(rows.map((row) => [row.catalog_item_id, row]));
  const allowed = new Map<string, string | null>();
  if (operation.action === "assignBlueprint") {
    const sources = new Set(rows.filter((row) => row.status === "active").map((row) => row.blueprint_id));
    for (const source of sources) {
      if (source) allowed.set(source, await moveRefusal(deps, source, operation.blueprintId));
    }
  }

  return itemIds.map((itemId) => {
    const row = byId.get(itemId);

    if (!row) {
      return {
        catalog_item_id: itemId,
        title: itemId,
        status: "missing",
        blueprint_id: null,
        category_ids: [],
        tags: [],
        outcome: "blocked",
        reason: "Catalog Item was not found.",
      };
    }

    return classifyBulkEditCandidate(row, operation, allowed);
  });
}

function classifyBulkEditCandidate(
  row: BulkEditCatalogItemRow,
  operation: BulkEditCatalogItemOperation,
  allowed: ReadonlyMap<string, string | null>,
): BulkEditCatalogItemCandidate {
  const candidate = {
    catalog_item_id: row.catalog_item_id,
    title: row.title,
    status: row.status,
    blueprint_id: row.blueprint_id,
    category_ids: asStringArray(row.category_ids),
    tags: normalizeTags(asStringArray(row.tags)),
  };
  const reason = bulkEditBlockedReason(candidate, operation, allowed);

  return {
    ...candidate,
    outcome: reason ? "blocked" : "ready",
    reason,
  };
}

function bulkEditBlockedReason(
  candidate: Omit<BulkEditCatalogItemCandidate, "outcome" | "reason">,
  operation: BulkEditCatalogItemOperation,
  allowed: ReadonlyMap<string, string | null>,
): string | null {
  if (operation.action === "assignBlueprint") {
    if (candidate.status !== "draft" && candidate.status !== "active") {
      return "Only draft or published items can change blueprint.";
    }
    if (candidate.blueprint_id === operation.blueprintId) return "Catalog Item already uses that blueprint.";
    if (candidate.status !== "active") return null;
    return candidate.blueprint_id && allowed.has(candidate.blueprint_id)
      ? allowed.get(candidate.blueprint_id)!
      : incompatibleBlueprint;
  }

  if (candidate.status === "archived") {
    return "Archived Catalog Items cannot be modified.";
  }

  if (operation.action === "assignCategory") {
    return candidate.category_ids.includes(operation.categoryId)
      ? "Catalog Item already belongs to that category."
      : null;
  }

  if (operation.action === "removeCategory") {
    return candidate.category_ids.includes(operation.categoryId)
      ? null
      : "Catalog Item does not belong to that category.";
  }

  if (operation.action === "clearTags") {
    return candidate.tags.length > 0 ? null : "Catalog Item already has no tags.";
  }

  const nextTags = tagsForBulkEdit(candidate.tags, operation);
  return arraysEqual(candidate.tags, nextTags) ? "Catalog Item already has those tags." : null;
}

function commandForBulkEdit(
  candidate: BulkEditCatalogItemCandidate,
  operation: BulkEditCatalogItemOperation,
): CatalogItemCommand {
  switch (operation.action) {
    case "assignBlueprint":
      return {
        type: "AssignBlueprintToCatalogItem",
        blueprintId: operation.blueprintId as BlueprintId,
        selectedAsDraft: candidate.status === "draft",
      };
    case "assignCategory":
      return {
        type: "AssignCatalogItemToCategory",
        categoryId: operation.categoryId as CategoryId,
      };
    case "removeCategory":
      return {
        type: "RemoveCatalogItemFromCategory",
        categoryId: operation.categoryId as CategoryId,
      };
    case "mergeTags":
      // Merged with the tags the item has when it is written, not those read when the job began.
      return { type: "MergeCatalogItemTags", tags: operation.tags };
    case "setTags":
    case "clearTags":
      return {
        type: "SetCatalogItemTags",
        tags: tagsForBulkEdit(candidate.tags, operation),
      };
    default:
      throw new CatalogDomainError("Unknown Catalog Item bulk edit action.");
  }
}

function normalizeBulkEditOperation(operation: BulkEditCatalogItemOperation): BulkEditCatalogItemOperation {
  switch (operation.action) {
    case "assignBlueprint": {
      const blueprintId = operation.blueprintId.trim();
      if (!blueprintId) {
        throw new CatalogDomainError("Bulk blueprint assignment requires a blueprint ID.");
      }

      return { action: operation.action, blueprintId };
    }
    case "assignCategory":
    case "removeCategory": {
      const categoryId = operation.categoryId.trim();
      if (!categoryId) {
        throw new CatalogDomainError("Bulk category edits require a category ID.");
      }

      return { action: operation.action, categoryId };
    }
    case "setTags":
    case "mergeTags": {
      const tags = normalizeTags(operation.tags);
      if (tags.length === 0) {
        throw new CatalogDomainError("Bulk tag edits require at least one tag.");
      }

      return { action: operation.action, tags };
    }
    case "clearTags":
      return operation;
    default:
      throw new CatalogDomainError("Unknown Catalog Item bulk edit action.");
  }
}

function tagsForBulkEdit(currentTags: readonly string[], operation: BulkEditCatalogItemOperation): string[] {
  if (operation.action === "clearTags") {
    return [];
  }

  if (operation.action === "mergeTags") {
    return normalizeTags([...currentTags, ...operation.tags]);
  }

  if (operation.action === "setTags") {
    return normalizeTags(operation.tags);
  }

  return normalizeTags(currentTags);
}

function normalizeTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].sort((left, right) => left.localeCompare(right));
}

function normalizeRequestedBulkEditItemIds(itemIds: readonly string[]): string[] {
  const normalized = Array.from(new Set(itemIds.map((itemId) => itemId.trim()).filter(Boolean)));

  if (normalized.length === 0) {
    throw new CatalogDomainError("Choose at least one Catalog Item to edit.");
  }

  return normalized;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function publicationReadinessMessage(
  readiness: Exclude<CatalogItemPublicationReadiness, "current-resolved">,
  missingTokens: readonly string[] = [],
): string {
  if (readiness === "degraded") {
    return missingTokens.length > 0
      ? `Display identity is degraded. Missing: ${missingTokens.join(", ")}.`
      : "Display identity is degraded.";
  }
  if (readiness === "outdated") {
    return "Display identity is outdated. Recheck and retry publication.";
  }
  return "Display identity is unavailable. Retry after Catalog projections recover.";
}

function sameStrings(left: readonly unknown[], right: readonly unknown[]): boolean {
  const leftStrings = left.filter((value): value is string => typeof value === "string");
  const rightStrings = right.filter((value): value is string => typeof value === "string");
  if (leftStrings.length !== left.length || rightStrings.length !== right.length) {
    return false;
  }
  const normalizedLeft = [...leftStrings].sort((a, b) => a.localeCompare(b));
  const normalizedRight = [...rightStrings].sort((a, b) => a.localeCompare(b));
  return arraysEqual(normalizedLeft, normalizedRight);
}

function sameFieldValues(left: readonly unknown[], right: CatalogItemState["fieldValues"]): boolean {
  const normalize = (values: readonly unknown[]) =>
    values
      .filter((value): value is FieldValue => Boolean(value && typeof value === "object" && "fieldId" in value))
      .map((value) => ({ fieldId: value.fieldId, value: value.value }))
      .sort((a, b) => a.fieldId.localeCompare(b.fieldId));
  const normalizedLeft = normalize(left);
  return normalizedLeft.length === left.length && sameJson(normalizedLeft, normalize(right));
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

function sameLocale(left: string, right: string): boolean {
  try {
    return normalizeLocaleCode(left) === normalizeLocaleCode(right);
  } catch {
    return false;
  }
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalJson(entry)]),
    );
  }
  return value;
}
