import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import type { PromotionTargetDiscovery } from "./promotion-target-discovery";

const addressSet = "catalog.catalog-item.image-urls-set";
const assetSetsSet = "catalog.catalog-item.product-asset-sets-set";

/**
 * True when an operator was the last to set or remove the Item's picture address, so no promotion replaces the picture.
 *
 * The events do not name their author, but only promotions write asset sets. An address a promotion wrote is therefore
 * one of an asset set the Item was given, or one that a record of the Item named. A promotion that takes the address
 * away writes the asset sets right after it.
 */
export function showsOperatorPicture(
  targetId: string,
  evidence: Pick<PromotionTargetDiscovery, "histories" | "bindings" | "sources">,
): boolean {
  const history = evidence.histories.get(`catalog.item-${targetId}`) ?? [];
  // A plan that stopped halfway already chose its picture, and only the same plan can finish it.
  for (const binding of evidence.bindings.values()) {
    if (!binding?.execution) continue;
    const planned = binding.execution.batches.flat();
    if (
      history.length < binding.execution.baselineVersion + planned.length &&
      planned.some(({ eventType }) => eventType === addressSet || eventType === assetSetsSet)
    )
      return false;
  }

  const addresses = history.flatMap(({ eventType, payload }, index) =>
    eventType === addressSet ? [{ index, urls: (payload as { imageUrls: readonly string[] }).imageUrls }] : [],
  );
  const last = addresses.at(-1);
  if (!last) return false;
  if (last.urls.length === 0)
    return addresses.some(({ urls }) => urls.length > 0) && history[last.index + 1]?.eventType !== assetSetsSet;

  const provided = new Set<string>();
  for (const { eventType, payload } of history) {
    if (eventType !== assetSetsSet) continue;
    for (const { source, variants } of (payload as { productAssetSets: readonly ProductAssetSet[] }).productAssetSets)
      for (const { publicUrl } of [source, ...variants]) provided.add(publicUrl);
  }
  for (const { revisions } of evidence.sources.values())
    for (const { normalized } of revisions)
      if (normalized && "imageUrls" in normalized) for (const url of normalized.imageUrls) provided.add(url);
  return !last.urls.every((url) => provided.has(url));
}
