import type { StoredEvent } from "@chase-sets/event-core/storage";
import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import type { PromotionTargetDiscovery } from "./promotion-target-discovery";

const addressSet = "catalog.catalog-item.image-urls-set";
const assetSetsSet = "catalog.catalog-item.product-asset-sets-set";

/**
 * True when an operator was the last to set or remove the Item's picture address, so no promotion replaces the picture.
 *
 * The events do not name their author, but only promotions write asset sets. An address a promotion wrote is therefore
 * one of an asset set the Item was given, or one that a record of the Item named.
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

  if (operatorRemovedAddress(history)) return true;
  const last = addressesOf(history).at(-1);
  if (!last) return false;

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

/**
 * True when the last address event took the address away and no promotion did it: that one empties the asset sets right
 * after. Making a stored picture's sizes again can also follow, but leaves a picture.
 */
export function operatorRemovedAddress(history: readonly Pick<StoredEvent, "eventType" | "payload">[]): boolean {
  const addresses = addressesOf(history);
  const last = addresses.at(-1);
  if (!last || last.urls.length > 0 || addresses.every(({ urls }) => urls.length === 0)) return false;
  const next = history[last.index + 1];
  return !(
    next?.eventType === assetSetsSet &&
    (next.payload as { productAssetSets: readonly ProductAssetSet[] }).productAssetSets.length === 0
  );
}

function addressesOf(history: readonly Pick<StoredEvent, "eventType" | "payload">[]) {
  return history.flatMap(({ eventType, payload }, index) =>
    eventType === addressSet ? [{ index, urls: (payload as { imageUrls: readonly string[] }).imageUrls }] : [],
  );
}
