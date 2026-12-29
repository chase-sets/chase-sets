import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { withDraftArchiveCheck } from "../../../support/authoring-support/draft-archive";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { assert } from "../../../support/runtime-support/common";
import { withCatalogAdminRealtimeInvalidation } from "../../../support/projection-support/realtime-invalidation";
import { afterCatalogSourceProjections } from "../../../support/projection-support/source-projection-gate";
import {
  createBulkLifecycleOperations,
  type BulkLifecycleOperations,
  type BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import {
  type CategoryState,
  type CategoryCommand,
  type CategoryEvent,
  initialCategoryState,
  decideCategory,
  evolveCategory,
} from "../domain/domain";
import {
  getCategoryDetail,
  getCategoryItemCounts,
  listCategories,
  listCategoryBulkRows,
  listCategoryIds,
  type CategoryListParams,
} from "../read-model/queries";
import { buildCatalogAdminCategoryProjectionHandlers } from "../read-model/admin-projection";
import { buildCategoryProjectionHandlers } from "../read-model/projection";

export type CategoryServices = Readonly<{
  commandHandler: CommandHandler<CategoryCommand, CategoryState, CategoryEvent>;
  listCategories: (params?: Parameters<typeof listCategories>[1]) => ReturnType<typeof listCategories>;
  getCategoryDetail: (categoryId: string) => ReturnType<typeof getCategoryDetail>;
  getCategoryItemCounts: (categoryIds: readonly string[]) => ReturnType<typeof getCategoryItemCounts>;
  bulkLifecycle: BulkLifecycleOperations<CategoryListParams, CategoryCommand, CategoryState, CategoryEvent>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createCategoryRuntime(deps: CatalogRuntimeDeps): CategoryServices {
  const aggregateRuntime = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<CategoryEvent>(),
    initialState: () => initialCategoryState,
    evolve: evolveCategory,
    decide: decideCategory,
  });
  const commandHandler = withDraftArchiveCheck({
    ...aggregateRuntime,
    db: deps.db,
    kind: "category",
    archive: "ArchiveCategory",
  });

  /**
   * Refuses a parent that is already below the Category. Parents are read from their own streams, so
   * every change that is stored counts, whatever the read models have applied. Two changes made at
   * the same moment do not see each other, and can still close a loop.
   */
  async function assertParentIsNotBelow(streamId: string, parentCategoryId: string | null | undefined) {
    const walked = new Set<string>();
    let above = parentCategoryId ? `catalog.category-${parentCategoryId}` : null;
    // A Category that is its own parent is the domain's to refuse.
    if (above === streamId) return;
    while (above && !walked.has(above)) {
      assert(
        above !== streamId,
        "The parent you chose is already below this Category. Choose another parent, or none.",
      );
      walked.add(above);
      const parent: string | null = (await aggregateRuntime.repository.load(above)).state.parentCategoryId;
      above = parent ? `catalog.category-${parent}` : null;
    }
  }

  const authoredCommandHandler: CategoryServices["commandHandler"] = async (input) => {
    const { command, streamId } = input;
    if (command.type === "CreateCategory" || command.type === "ReviseCategory") {
      await assertParentIsNotBelow(streamId, command.parentCategoryId);
    }
    return commandHandler(input);
  };

  const projectors = [
    createProjectionHandlerSet({
      projectionName: "catalog-category-projection",
      handlers: buildCategoryProjectionHandlers(deps.db),
    }),
    createProjectionHandlerSet({
      projectionName: "catalog-admin-category-projection",
      handlers: withCatalogAdminRealtimeInvalidation(
        afterCatalogSourceProjections(buildCatalogAdminCategoryProjectionHandlers(deps.db), deps.db),
        deps.db,
        { projectionName: "catalog-admin-category-projection", surface: "categories" },
      ),
    }),
  ];
  const bulkLifecycle = createBulkLifecycleOperations<
    CategoryListParams,
    CategoryCommand,
    CategoryState,
    CategoryEvent
  >({
    actions: [
      {
        action: "publish",
        readyStatus: "draft",
        command: { type: "PublishCategory" },
        streamId: (id) => `catalog.category-${id}`,
        blockedReason: (status) => `Only draft Categories can be published. Current status: ${status}.`,
      },
      {
        action: "deprecate",
        readyStatus: "active",
        command: { type: "DeprecateCategory" },
        streamId: (id) => `catalog.category-${id}`,
        blockedReason: (status) => `Only active Categories can be deprecated. Current status: ${status}.`,
      },
      {
        action: "archive",
        readyStatus: "deprecated",
        command: { type: "ArchiveCategory" },
        streamId: (id) => `catalog.category-${id}`,
        blockedReason: (status) => `Only deprecated Categories can be archived in bulk. Current status: ${status}.`,
      },
    ],
    commandHandler,
    resolveIds: (selection: BulkSelection<CategoryListParams>) =>
      selection.mode === "ids" ? Promise.resolve(selection.ids) : listCategoryIds(deps.db, selection.query),
    loadRows: (ids) => listCategoryBulkRows(deps.db, ids),
  });

  return {
    commandHandler: authoredCommandHandler,
    listCategories: (params) => listCategories(deps.db, params),
    getCategoryDetail: (categoryId) => getCategoryDetail(deps.db, categoryId),
    getCategoryItemCounts: (categoryIds) => getCategoryItemCounts(deps.db, categoryIds),
    bulkLifecycle,
    projectors,
  };
}
