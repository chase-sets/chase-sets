import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { InventorySelectedOptionEntry } from "../../inventory-items/integrations/catalog/versioning";
import { channelSkuHeldReason, type ChannelSkuHeldReason } from "../domain/seller-copy";
import { readChannelSkuLink } from "../read-model/store";

export type ChannelSkuImportReference = Readonly<{ providerKey: string; externalKey: string }>;

/**
 * What a seller's own SKU links say about an import row. `unlinked` means none of the row's
 * TCGplayer SKUs has a link yet. Any link that is not an un-ignored match holds the row; there is
 * no fall-through to a looser Catalog reference while the seller's link is open.
 */
export type ChannelSkuImportGate<Reference extends ChannelSkuImportReference = ChannelSkuImportReference> =
  | Readonly<{ kind: "unlinked" }>
  | Readonly<{
      kind: "linked";
      reference: Reference;
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly InventorySelectedOptionEntry[];
    }>
  | Readonly<{ kind: "held"; reference: Reference; reason: ChannelSkuHeldReason }>;

const TCGPLAYER_SKU = /^sku:([1-9]\d{0,15})$/;

export function channelSkuIdOf(reference: ChannelSkuImportReference): string | null {
  if (reference.providerKey !== "tcgplayer") return null;
  return TCGPLAYER_SKU.exec(reference.externalKey)?.[1] ?? null;
}

export async function readChannelSkuImportGate<Reference extends ChannelSkuImportReference>(
  db: PgQueryable,
  accountId: string,
  references: readonly Reference[],
): Promise<ChannelSkuImportGate<Reference>> {
  let linked: Extract<ChannelSkuImportGate<Reference>, { kind: "linked" }> | null = null;
  const seen = new Set<string>();
  for (const reference of references) {
    const skuId = channelSkuIdOf(reference);
    if (!skuId || seen.has(skuId)) continue;
    seen.add(skuId);
    const link = await readChannelSkuLink(db, { accountId, skuId });
    if (!link) continue;
    if (link.ignored) return { kind: "held", reference, reason: "ignored" };
    if (link.state !== "matched" || !link.catalogItemId || !link.productId) {
      const fallback = link.state === "needs-you" ? "choose-details" : "not-in-catalog";
      return {
        kind: "held",
        reference,
        reason: link.state === "matching" ? "matching" : channelSkuHeldReason(link.reason, fallback),
      };
    }
    // Two of the row's SKUs matched to different products prove neither.
    if (linked && linked.productId !== link.productId) {
      return { kind: "held", reference, reason: "catalog-reference-conflict" };
    }
    linked ??= {
      kind: "linked",
      reference,
      catalogItemId: link.catalogItemId,
      productId: link.productId,
      selectedOptions: link.selectedOptions,
    };
  }
  return linked ?? { kind: "unlinked" };
}

/**
 * The reason a row may not stock its resolved Product under the gate, or null when it may. A
 * linked SKU admits only the exact Product its link names.
 */
export function channelSkuImportRefusal(
  gate: ChannelSkuImportGate,
  resolved: Readonly<{ catalogItemId: string | null; productId: string | null }>,
): ChannelSkuHeldReason | null {
  if (gate.kind === "held") return gate.reason;
  if (
    gate.kind === "linked" &&
    (resolved.catalogItemId !== gate.catalogItemId || resolved.productId !== gate.productId)
  )
    return "linked-elsewhere";
  return null;
}
