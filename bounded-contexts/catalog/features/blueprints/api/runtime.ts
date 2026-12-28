import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { withDraftArchiveCheck } from "../../../support/authoring-support/draft-archive";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { withCatalogAdminRealtimeInvalidation } from "../../../support/projection-support/realtime-invalidation";
import { afterCatalogSourceProjections } from "../../../support/projection-support/source-projection-gate";
import {
  createBulkLifecycleOperations,
  type BulkLifecycleOperations,
  type BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import {
  type BlueprintState,
  type BlueprintCommand,
  type BlueprintEvent,
  initialBlueprintState,
  decideBlueprint,
  evolveBlueprint,
} from "../domain/domain";
import {
  getBlueprintDetail,
  listBlueprintBulkRows,
  listBlueprintIds,
  listBlueprints,
  type BlueprintListParams,
} from "../read-model/queries";
import { buildCatalogAdminBlueprintProjectionHandlers } from "../read-model/admin-projection";
import { buildBlueprintProjectionHandlers } from "../read-model/projection";

export type BlueprintServices = Readonly<{
  commandHandler: CommandHandler<BlueprintCommand, BlueprintState, BlueprintEvent>;
  listBlueprints: (params?: Parameters<typeof listBlueprints>[1]) => ReturnType<typeof listBlueprints>;
  getBlueprintDetail: (blueprintId: string) => ReturnType<typeof getBlueprintDetail>;
  bulkLifecycle: BulkLifecycleOperations<BlueprintListParams, BlueprintCommand, BlueprintState, BlueprintEvent>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createBlueprintRuntime(deps: CatalogRuntimeDeps): BlueprintServices {
  const aggregateRuntime = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<BlueprintEvent>(),
    initialState: () => initialBlueprintState,
    evolve: evolveBlueprint,
    decide: decideBlueprint,
  });
  const commandHandler = withDraftArchiveCheck({
    ...aggregateRuntime,
    db: deps.db,
    kind: "blueprint",
    archive: "ArchiveBlueprint",
  });

  const projectors = [
    createProjectionHandlerSet({
      projectionName: "catalog-blueprint-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildBlueprintProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-blueprint-projection",
        surface: "blueprints",
      }),
    }),
    createProjectionHandlerSet({
      projectionName: "catalog-admin-blueprint-detail-projection",
      handlers: afterCatalogSourceProjections(buildCatalogAdminBlueprintProjectionHandlers(deps.db), deps.db),
    }),
  ];
  const bulkLifecycle = createBulkLifecycleOperations<
    BlueprintListParams,
    BlueprintCommand,
    BlueprintState,
    BlueprintEvent
  >({
    actions: [
      {
        action: "publish",
        readyStatus: "draft",
        command: { type: "PublishBlueprint" },
        streamId: (id) => `catalog.blueprint-${id}`,
        blockedReason: (status) => `Only draft Blueprints can be published. Current status: ${status}.`,
      },
      {
        action: "deprecate",
        readyStatus: "active",
        command: { type: "DeprecateBlueprint" },
        streamId: (id) => `catalog.blueprint-${id}`,
        blockedReason: (status) => `Only active Blueprints can be deprecated. Current status: ${status}.`,
      },
      {
        action: "archive",
        readyStatus: "deprecated",
        command: { type: "ArchiveBlueprint" },
        streamId: (id) => `catalog.blueprint-${id}`,
        blockedReason: (status) => `Only deprecated Blueprints can be archived in bulk. Current status: ${status}.`,
      },
    ],
    commandHandler,
    resolveIds: (selection: BulkSelection<BlueprintListParams>) =>
      selection.mode === "ids" ? Promise.resolve(selection.ids) : listBlueprintIds(deps.db, selection.query),
    loadRows: (ids) => listBlueprintBulkRows(deps.db, ids),
  });

  return {
    commandHandler,
    listBlueprints: (params) => listBlueprints(deps.db, params),
    getBlueprintDetail: (blueprintId) => getBlueprintDetail(deps.db, blueprintId),
    bulkLifecycle,
    projectors,
  };
}
