import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { InventorySelectedOptionEntry } from "../../inventory-items/integrations/catalog/versioning";
import { channelSkuHeldReason, isUnreadChannelSku, type ChannelSkuHeldReason } from "../domain/seller-copy";
import { lockChannelSkuLinks, readChannelSkuLinks, type ChannelSkuLinkRow } from "../read-model/store";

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

export function channelSkuIdsOf(references: readonly ChannelSkuImportReference[]): readonly string[] {
  return [...new Set(references.flatMap((reference) => channelSkuIdOf(reference) ?? []))];
}

/** What the row's links say, for validation and review. It locks nothing and never admits stock by itself. */
export async function readChannelSkuImportGate<Reference extends ChannelSkuImportReference>(
  db: PgQueryable,
  accountId: string,
  references: readonly Reference[],
): Promise<ChannelSkuImportGate<Reference>> {
  const links = await readChannelSkuLinks(db, { accountId, skuIds: channelSkuIdsOf(references) });
  return channelSkuImportGateOf(references, links);
}

/**
 * The gate a stock commit acts on. It locks each SKU's fence and link until `db`'s transaction ends,
 * so `db` must be the transaction that writes the stock: link creation, reopening, answers and
 * ignores for these SKUs wait for that write, and the write never acts on a link that has changed.
 */
export async function fenceChannelSkuImportGate<Reference extends ChannelSkuImportReference>(
  db: PgQueryable,
  accountId: string,
  references: readonly Reference[],
): Promise<ChannelSkuImportGate<Reference>> {
  const links = await lockChannelSkuLinks(db, { accountId, skuIds: channelSkuIdsOf(references) });
  return channelSkuImportGateOf(references, links);
}

function channelSkuImportGateOf<Reference extends ChannelSkuImportReference>(
  references: readonly Reference[],
  rows: readonly ChannelSkuLinkRow[],
): ChannelSkuImportGate<Reference> {
  const bySku = new Map(rows.map((row) => [row.skuId, row]));
  let linked: Extract<ChannelSkuImportGate<Reference>, { kind: "linked" }> | null = null;
  const seen = new Set<string>();
  for (const reference of references) {
    const skuId = channelSkuIdOf(reference);
    if (!skuId || seen.has(skuId)) continue;
    seen.add(skuId);
    const link = bySku.get(skuId);
    if (!link) continue;
    if (link.ignored) return { kind: "held", reference, reason: "ignored" };
    if (link.state !== "matched" || !link.catalogItemId || !link.productId) {
      const fallback = link.state === "needs-you" ? "choose-details" : "not-in-catalog";
      return {
        kind: "held",
        reference,
        // Nothing is being read for a matching SKU the Catalog cannot name, so it is not in the catalog.
        reason:
          link.state === "matching" && link.readable
            ? isUnreadChannelSku(link)
              ? "not-read"
              : "matching"
            : channelSkuHeldReason(link.reason, fallback),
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
