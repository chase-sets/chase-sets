import { isDeepStrictEqual } from "node:util";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CatalogRuntimeDeps } from "../../../../support/authoring-support/runtime-support";
import { resolveLocalizedTextMap } from "../../../../support/runtime-support/common";
import type { CatalogItemId } from "../../../../ids";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
  type CatalogItemState,
} from "../../../catalog-items/domain/domain";
import {
  requireAppliedRevision,
  SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
  type SourceObservationRevision,
} from "../../domain/domain";
import type { SourceObservationDetailRow } from "../../read-model/queries";
import type { CatalogProviderIntegrationProfileVersionReader } from "../source-observation-runtime-contracts";
import {
  loadCatalogItemPromotionProfile,
  previewCatalogItemPromotionPlan,
  requireCatalogItemPromotionObservation,
  requireSourceObservationMappingContract,
} from "../source-observation-promotion-execution";
import { catalogProviderSourceMappingFingerprint } from "./provider-source-observation-normalizer";
import {
  foldPromotionTargetSource,
  locatedPromotionSourceTargets,
  type PromotionTargetDiscovery,
} from "./promotion-target-discovery";
import {
  promotionTargetKeyIdentity,
  promotionProductOptions,
  sourceObservationTargetId,
  sourceObservationTargetKeys,
} from "./promotion-target-identity";
import type {
  PromotionTargetAuthority,
  PromotionTargetExclusion,
  PromotionTargetSession,
} from "./promotion-target-exclusion";
import type { CatalogPromotionCurrentItem } from "./promotion-display-identity";
import { planAsCreated, plansWithAnyNote } from "./picture-note-plan";
import { guardPromotionMaterial } from "./promotion-material-guards";
import { canonicalPromotionReferenceText } from "./promotion-reference-canonicalization";
import {
  catalogProviderPromotionPlanFingerprint,
  type CatalogProviderPromotionCommandPlan,
  type CatalogProviderPromotionPicturePlan,
} from "./provider-promotion-command-planner";
import { promotionImageFallbackCommand } from "./promotion-image-fallback";

export function promotionCurrentItem(state: CatalogItemState): CatalogPromotionCurrentItem | null {
  if (!state.id) return null;
  return {
    catalog_item_id: state.id,
    language_code: state.languageCode,
    status: state.status,
    title: resolveLocalizedTextMap(state.title, state.languageCode),
    subtitle: state.subtitle ? resolveLocalizedTextMap(state.subtitle, state.languageCode) : null,
    blueprint_id: state.blueprintId,
    field_values: state.fieldValues,
    category_ids: state.categoryIds,
    image_fallback: state.imageFallback,
  };
}

export async function acquireSourceObservationTarget(input: {
  deps: CatalogRuntimeDeps;
  boundary: PromotionTargetExclusion;
  observation: SourceObservationDetailRow;
  /** The revision the plan is made from. An older one than the record has now writes no Item. */
  revision: SourceObservationRevision;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  selectedTargetId: CatalogItemId | null;
  expectedBlueprintId: string;
  context: EventStoreContext;
  validateAuthority: PromotionTargetAuthority;
}): Promise<PromotionTargetSession> {
  const sourceHistory = await readCompleteStream(input.deps.eventStore, {
    streamId: `catalog.source-observation-${input.observation.observation_id}`,
    omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
  });
  const source = foldPromotionTargetSource(input.observation.observation_id, sourceHistory).state;
  if (
    !isDeepStrictEqual(source.normalized, input.observation.normalized) ||
    source.providerKey !== input.observation.provider_key ||
    source.externalKey !== input.observation.external_key ||
    source.status !== input.observation.status ||
    source.promotedCatalogItemId !== input.observation.promoted_catalog_item_id
  ) {
    throw new Error("promotion-target-source-projection-outdated");
  }
  requireAppliedRevision(source, input.revision);
  const fallback = sourceObservationTargetId(source.id!);
  const incomingKeys = sourceObservationTargetKeys(source);
  const productOptions = new Map<string, unknown>();
  for (const reference of source.normalized!.externalProductReferences ?? []) {
    const identity = promotionTargetKeyIdentity({
      level: "product",
      providerKey: reference.providerKey,
      externalKey: reference.externalKey,
    });
    const options = promotionProductOptions(reference.selectedOptions);
    if (productOptions.has(identity) && !isDeepStrictEqual(productOptions.get(identity), options))
      throw new Error("promotion-target-product-options-conflict");
    productOptions.set(identity, options);
  }
  return input.boundary.acquire({
    keys: incomingKeys,
    additionalTargetIds: [...new Set([fallback, ...(input.selectedTargetId ? [input.selectedTargetId] : [])])],
    observationId: input.observation.observation_id,
    context: input.context,
    validateAuthority: input.validateAuthority,
    selectTarget: async (evidence, guard) => {
      const reread = evidence.sources.get(source.id!)?.state;
      if (!isDeepStrictEqual(source, reread)) throw new Error("promotion-target-source-changed");
      for (const key of incomingKeys) {
        const shared = evidence.shared.get(promotionTargetKeyIdentity(key));
        if (!shared) continue;
        // This plan links every id its record carries, and a retained plan is proven against that same
        // record, so the id cannot be left off here. Only the candidate path can promote such a card.
        const ownItemHolds = source.promotedCatalogItemId !== null && shared.holders.has(source.promotedCatalogItemId);
        if (!ownItemHolds && (shared.current || shared.holders.size > 0))
          throw new Error("promotion-target-shared-reference");
      }
      const candidates = new Set<string>();
      const ownedKeys = new Set([...evidence.keys.keys()]);
      for (const binding of evidence.bindings.values()) if (binding) candidates.add(binding.targetId);
      for (const [id, item] of evidence.items) {
        const ownsKey = [
          ...item.externalCatalogItemReferences.map((key) => ({
            level: "item" as const,
            providerKey: key.providerKey,
            externalKey: key.externalKey,
          })),
          ...item.externalProductReferences.map((key) => ({
            level: "product" as const,
            providerKey: key.providerKey,
            externalKey: key.externalKey,
          })),
        ].some((key) => ownedKeys.has(promotionTargetKeyIdentity(key)));
        if (ownsKey) candidates.add(id);
      }
      for (const retained of evidence.sources.values()) {
        const located = locatedPromotionSourceTargets(evidence, retained);
        for (const id of located) {
          const item = evidence.items.get(id);
          if (!item?.id) {
            if (retained.revisions.some((revision) => revision.promotedCatalogItemId === id))
              throw new Error("promotion-target-missing-recorded-target");
            continue;
          }
          if (item.status !== "active" && item.status !== "draft") throw new Error("promotion-target-inactive");
          const proof = await proveRetainedCreate(input, evidence, retained.revisions, id, guard);
          if (
            proof === "prefix" &&
            (retained.state.id !== source.id ||
              id !== fallback ||
              (input.selectedTargetId && input.selectedTargetId !== id))
          )
            throw new Error("promotion-target-retained-prefix");
          candidates.add(id);
        }
      }
      if (candidates.size > 1) throw new Error("promotion-target-ambiguous");
      const winner = [...candidates][0];
      if (winner && input.selectedTargetId && winner !== input.selectedTargetId)
        throw new Error("promotion-target-bound-elsewhere");
      const target = winner ?? input.selectedTargetId ?? fallback;
      const state = evidence.items.get(target);
      if (!state) throw new Error("promotion-target-missing-target-evidence");
      if (state.id && state.status !== "draft" && state.status !== "active")
        throw new Error("promotion-target-inactive");
      if (
        state.id &&
        (state.languageCode !== source.languageCode ||
          (state.blueprintId !== input.expectedBlueprintId && !(target === fallback && state.blueprintId === null)))
      )
        throw new Error("promotion-target-incompatible-item");
      for (const reference of source.normalized!.externalProductReferences ?? []) {
        const linked = state.externalProductReferences.find(
          (candidate) =>
            canonicalPromotionReferenceText(candidate.providerKey) ===
              canonicalPromotionReferenceText(reference.providerKey) &&
            canonicalPromotionReferenceText(candidate.externalKey) ===
              canonicalPromotionReferenceText(reference.externalKey),
        );
        if (
          linked &&
          !isDeepStrictEqual(
            promotionProductOptions(linked.selectedOptions),
            promotionProductOptions(reference.selectedOptions),
          )
        )
          throw new Error("promotion-target-product-options-conflict");
      }
      return target;
    },
  });
}

async function proveRetainedCreate(
  input: Parameters<typeof acquireSourceObservationTarget>[0],
  evidence: PromotionTargetDiscovery,
  revisions: readonly ReturnType<typeof foldPromotionTargetSource>["state"][],
  targetId: string,
  guard: PromotionTargetSession["guard"],
): Promise<"complete" | "prefix"> {
  const history = evidence.histories.get(`catalog.item-${targetId}`)!;
  const item = evidence.items.get(targetId)!;
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  const actual = history.map(codec.decode);
  const recordedFallbacks = actual.flatMap((event) =>
    event.type === "catalog.catalog-item.image-fallback-set" ? [event.data.imageFallback] : [],
  );
  const assetSets = new Map<string, CatalogItemState["productAssetSets"][number] | null>([["null", null]]);
  for (const event of actual) {
    if (event.type === "catalog.catalog-item.product-asset-sets-set") {
      for (const asset of event.data.productAssetSets) assetSets.set(JSON.stringify(asset), asset);
    }
  }
  const pictures: readonly Readonly<{
    productAssetSet: CatalogItemState["productAssetSets"][number] | null;
    picturePlan?: CatalogProviderPromotionPicturePlan;
  }>[] = [
    ...[...assetSets.values()].map((productAssetSet) => ({ productAssetSet })),
    { productAssetSet: null, picturePlan: "kept" },
    { productAssetSet: null, picturePlan: "unchecked" },
  ];
  const validated = [];
  for (const source of revisions) {
    const available = await input.profileVersions.listProfileVersions(source.providerKey);
    const sourceVersions = available.filter(
      (version) =>
        version.profileKey === source.sourceProfileKey && version.profileVersion === source.sourceProfileVersion,
    );
    if (
      sourceVersions.length !== 1 ||
      catalogProviderSourceMappingFingerprint(requireSourceObservationMappingContract(sourceVersions[0])) !==
        source.sourceMappingFingerprint
    )
      throw new Error("promotion-target-source-fingerprint-conflict");
    const versions = available.filter(
      (version) =>
        version.profileKey === (source.promotionProfileKey ?? source.sourceProfileKey) &&
        version.profileVersion === (source.promotionProfileVersion ?? source.sourceProfileVersion),
    );
    if (versions.length !== 1) throw new Error("promotion-target-missing-profile-evidence");
    const version = versions[0];
    if (!version || !source.normalized || !source.sourceMappingFingerprint)
      throw new Error("promotion-target-missing-profile-evidence");
    validated.push({
      source,
      version,
      normalized: requireCatalogItemPromotionObservation(source.normalized, source.providerKey),
    });
  }
  for (const [index, { source, version, normalized }] of validated.entries()) {
    const catalogMapping = await loadCatalogItemPromotionProfile(input.deps, version.profile);
    await guardPromotionMaterial({
      deps: input.deps,
      session: { guard },
      profile: version.profile,
      mapping: catalogMapping,
      normalized,
    });
    if (
      !source.promotionPlanFingerprint ||
      source.promotionPlanFingerprint === validated[index - 1]?.source.promotionPlanFingerprint
    )
      continue;
    let matched = false;
    for (const picture of pictures) {
      if (matched) break;
      for (const mode of ["create", "refresh"] as const) {
        for (const promoteAsDraft of [false, true]) {
          const plan = await previewCatalogItemPromotionPlan({
            deps: input.deps,
            catalogItemId: targetId as CatalogItemId,
            mode,
            normalized,
            providerKey: source.providerKey,
            externalKey: source.externalKey,
            providerProfile: version.profile,
            providerProfileVersion: version,
            catalogMapping,
            ...picture,
            currentItem: mode === "refresh" ? promotionCurrentItem(item) : null,
            promoteAsDraft,
          });
          if (
            plan.status === "planned" &&
            plansWithAnyNote(plan.plan, normalized).some((each) =>
              matchesRetainedPromotionFingerprint(
                each,
                source.promotionPlanFingerprint!,
                version.profile.catalogFieldMapping.blueprintKey,
                source.languageCode,
                recordedFallbacks,
              ),
            )
          )
            matched = true;
        }
      }
    }
    if (!matched) throw new Error("promotion-target-retained-fingerprint-conflict");
  }
  for (const { source, version, normalized } of validated.reverse()) {
    const catalogMapping = await loadCatalogItemPromotionProfile(input.deps, version.profile);
    for (const picture of pictures) {
      for (const promoteAsDraft of [false, true]) {
        const plan = await previewCatalogItemPromotionPlan({
          deps: input.deps,
          catalogItemId: targetId as CatalogItemId,
          mode: "create",
          normalized,
          providerKey: source.providerKey,
          externalKey: source.externalKey,
          providerProfile: version.profile,
          providerProfileVersion: version,
          catalogMapping,
          ...picture,
          promoteAsDraft,
        });
        if (plan.status !== "planned") continue;
        const created = planAsCreated(plan.plan, normalized, history);
        const previousCommands = withoutImageFallback(created);
        const previousFingerprint =
          previousCommands.length === created.commands.length
            ? null
            : catalogProviderPromotionPlanFingerprint({ ...created, commands: previousCommands });
        const retainedLegacyCreate =
          previousFingerprint !== null &&
          (source.promotionPlanFingerprint === previousFingerprint ||
            [...evidence.bindings.values()].some(
              (binding) => binding?.execution?.planFingerprint === previousFingerprint,
            ));
        const commands = retainedLegacyCreate ? previousCommands : created.commands;
        let state = initialCatalogItemState;
        const expected: CatalogItemEvent[] = [];
        for (const [index, command] of commands.entries()) {
          const events = decideCatalogItem(state, command);
          state = events.reduce(evolveCatalogItem, state);
          expected.push(...events);
          if (actual.length === expected.length && isDeepStrictEqual(actual, expected))
            return index === commands.length - 1 ? "complete" : "prefix";
        }
        if (actual.length >= expected.length && isDeepStrictEqual(actual.slice(0, expected.length), expected))
          return "complete";
        if (!source.promotedCatalogItemId || source.promotedCatalogItemId === targetId) {
          const refresh = await previewCatalogItemPromotionPlan({
            deps: input.deps,
            catalogItemId: targetId as CatalogItemId,
            mode: "refresh",
            normalized,
            providerKey: source.providerKey,
            externalKey: source.externalKey,
            providerProfile: version.profile,
            providerProfileVersion: version,
            catalogMapping: await loadCatalogItemPromotionProfile(input.deps, version.profile),
            ...picture,
            currentItem: promotionCurrentItem(item),
            promoteAsDraft,
          });
          for (const refreshed of refresh.status === "planned" ? plansWithAnyNote(refresh.plan, normalized) : []) {
            const after = withoutImageFallback(refreshed).reduce(
              (state, command) => decideCatalogItem(state, command).reduce(evolveCatalogItem, state),
              item,
            );
            if (
              isDeepStrictEqual(after, item) &&
              (!source.promotionPlanFingerprint ||
                matchesRetainedPromotionFingerprint(
                  refreshed,
                  source.promotionPlanFingerprint,
                  version.profile.catalogFieldMapping.blueprintKey,
                  source.languageCode,
                  recordedFallbacks,
                ))
            )
              return "complete";
          }
        }
      }
    }
  }
  throw new Error("promotion-target-retained-history-conflict");
}

function withoutImageFallback(plan: CatalogProviderPromotionCommandPlan) {
  return plan.commands.filter((command) => command.type !== "SetCatalogItemImageFallback");
}

// A legacy plan did not write a fallback. A refresh that did may now omit it
// because that write is already in the stream (even if the operator later changed it).
function matchesRetainedPromotionFingerprint(
  plan: CatalogProviderPromotionCommandPlan,
  fingerprint: string,
  blueprintKey: string,
  languageCode: string,
  recordedFallbacks: readonly NonNullable<CatalogItemState["imageFallback"]>[],
): boolean {
  const commands = withoutImageFallback(plan);
  const includesFallback = commands.length !== plan.commands.length;
  if (!includesFallback && fingerprint === plan.planFingerprint) return true;
  if (includesFallback && fingerprint === catalogProviderPromotionPlanFingerprint({ ...plan, commands })) return true;

  const fallback = promotionImageFallbackCommand(blueprintKey, languageCode);
  return (
    fallback !== null &&
    (plan.mode === "create" || recordedFallbacks.some((value) => isDeepStrictEqual(value, fallback.imageFallback))) &&
    fingerprint ===
      (includesFallback
        ? plan.planFingerprint
        : catalogProviderPromotionPlanFingerprint({ ...plan, commands: [...commands, fallback] }))
  );
}
