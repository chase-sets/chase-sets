import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { t } from "../../ui/localization/translator";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import type { ReferenceRecordId } from "../../../../ids";
import type { CatalogRuntimeDeps } from "../../../../support/authoring-support/runtime-support";
import {
  resolvePromotionReferenceHierarchyReadOnly,
  type ReferenceHierarchySourceObservationNormalized,
} from "../source-observation-promotion-reference-hierarchy";
import type { CatalogProviderIntegrationProfile } from "../provider-integration-profiles";
import type { CatalogProviderPromotionResolvedCatalogMapping } from "./provider-promotion-command-planner";
import type { PromotionTargetSession } from "./promotion-target-exclusion";

export const promotionProfileAuthorityLock = "LOCK TABLE catalog_provider_integration_profile_versions IN SHARE MODE";

export function promotionMaterialCategory(streamId: string) {
  if (streamId.startsWith("catalog.source-observation-")) return "source";
  // Item histories include empty targets and negative unlink/inactive evidence.
  if (streamId.startsWith("catalog.item-")) return "item";
  if (streamId.startsWith("catalog.promotion-target-")) return "binding";
  if (streamId.startsWith("catalog.reference-type-") || streamId.startsWith("catalog.reference-record-"))
    return "reference-authority";
  throw new Error(`promotion-target-outside-material-set:${streamId}`);
}

export function buildPromotionMaterialGuards(
  versions: ReadonlyMap<string, number>,
  context: EventStoreContext,
): readonly AppendToStreamInput[] {
  return [...versions]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([streamId, version]) => {
      promotionMaterialCategory(streamId);
      if (!Number.isSafeInteger(version) || version < 0) throw new Error("promotion-target-invalid-guard");
      return { streamId, expectedVersion: version, events: [], context };
    });
}

/**
 * `chosenReferenceRecordId` is the record a plan was made with. When promotion would choose another one now, the
 * versions read here would protect the wrong record, so this is a conflict and the plan is made again.
 */
export async function guardPromotionMaterial(input: {
  deps: CatalogRuntimeDeps;
  session: Pick<PromotionTargetSession, "guard">;
  profile: CatalogProviderIntegrationProfile;
  mapping: CatalogProviderPromotionResolvedCatalogMapping;
  normalized: ReferenceHierarchySourceObservationNormalized;
  scopeRecordId?: string;
  chosenReferenceRecordId?: ReferenceRecordId;
}): Promise<void> {
  const { targetReferenceRecordId, versions } = await readPromotionMaterial(input);
  if (input.chosenReferenceRecordId && input.chosenReferenceRecordId !== targetReferenceRecordId)
    throw createEventStoreError(
      "concurrency_conflict",
      t("catalog.features.sourceObservations.api.promotion.itemChanged"),
    );
  for (const [streamId, version] of versions) input.session.guard(streamId, version);
}

/** The record promotion would choose now, with every stream version that choice rests on. */
export async function readPromotionMaterial(input: {
  deps: CatalogRuntimeDeps;
  profile: CatalogProviderIntegrationProfile;
  normalized: ReferenceHierarchySourceObservationNormalized;
  scopeRecordId?: string;
}): Promise<Readonly<{ targetReferenceRecordId: ReferenceRecordId; versions: ReadonlyMap<string, number> }>> {
  const versions = new Map<string, number>();
  const deps: CatalogRuntimeDeps = {
    ...input.deps,
    eventStore: {
      ...input.deps.eventStore,
      async readStream(request) {
        promotionMaterialCategory(request.streamId);
        const events = await input.deps.eventStore.readStream(request);
        versions.set(
          request.streamId,
          Math.max(versions.get(request.streamId) ?? 0, events.at(-1)?.streamVersion ?? 0),
        );
        return events;
      },
    },
  };
  const resolved = await resolvePromotionReferenceHierarchyReadOnly({
    deps,
    profile: input.profile,
    normalized: input.normalized,
    scopeRecordId: input.scopeRecordId,
  });
  // The Yu-Gi-Oh! lookup resolves a projected id without folding it; fence that
  // actual selected reference too, without inventing a selection-generation owner.
  for (const id of Object.values(resolved.referenceRecordIdsByTypeKey)) {
    const streamId = `catalog.reference-record-${id}`;
    if (!versions.has(streamId)) await readCompleteStream(deps.eventStore, { streamId });
  }
  return { targetReferenceRecordId: resolved.targetReferenceRecordId, versions };
}
