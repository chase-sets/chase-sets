import { createHash } from "node:crypto";
import { t } from "../ui/localization/translator";
import type {
  ChannelPickList,
  ChannelPickRow,
  PickAllocation,
  PickCount,
  PickDetails,
  PickedCard,
  PickSort,
  ReadyPickOrder,
} from "../api/pick-contract";

export type PickLine = PickedCard &
  PickDetails &
  Readonly<{
    storageLocationId: string;
    locationCode: string;
    bin: string;
    itemTitle: string;
    allocation: PickAllocation;
  }>;

export type PickOrder = Readonly<{ order: ReadyPickOrder; lines: readonly PickLine[] }>;

export function productKey(product: Pick<PickedCard, "providerKey" | "sku" | "catalogItemId" | "productId">) {
  return JSON.stringify([product.providerKey, product.sku, product.catalogItemId, product.productId]);
}

const natural = new Intl.Collator("en", { numeric: true });

/** Cards with no known set or number come after the ones a picker can find by it. */
const known = (left: string | null, right: string | null) =>
  left && right ? natural.compare(left, right) : Number(!left) - Number(!right);

/** Always one location at a time, and within it the order the picker chose. */
const compare = (sort: PickSort) => (left: ChannelPickRow, right: ChannelPickRow) => {
  const name = natural.compare(left.itemTitle, right.itemTitle);
  const card = known(left.setName, right.setName) || known(left.number, right.number);
  return (
    natural.compare(left.locationCode, right.locationCode) ||
    natural.compare(left.bin, right.bin) ||
    natural.compare(left.storageLocationId, right.storageLocationId) ||
    (sort === "name" ? name || card : card || name) ||
    natural.compare(left.sku, right.sku) ||
    left.rowId.localeCompare(right.rowId)
  );
};

export function variantBlock(product: PickDetails) {
  return product.printing !== null && product.language !== null
    ? null
    : {
        reason:
          product.printing !== null
            ? t("fulfillment.features.channelFulfillment.picks.unknownLanguage")
            : product.language !== null
              ? t("fulfillment.features.channelFulfillment.picks.unknownPrinting")
              : t("fulfillment.features.channelFulfillment.picks.unknownBoth"),
        nextAction: t("fulfillment.features.channelFulfillment.picks.verify"),
      };
}

export function consolidatePicks(
  orders: readonly PickOrder[],
  counts: readonly PickCount[],
  saved: readonly PickCount[] = [],
  exact = false,
  sort: PickSort = "set",
): ChannelPickList | { error: "rows_changed" } | null {
  // Posted counts must each name a row of this work. Saved counts are the base the posted ones
  // change, and a saved row whose work no longer exists simply drops out. A save (`exact`) must
  // name each row exactly: a count made before the row's evidence changed never replaces a saved
  // one, while a preview shows such a row afresh.
  const remaining = new Map(counts.map((count) => [count.rowId.slice(0, 32), count]));
  if (!orders.length || remaining.size !== counts.length) return null;
  const base = new Map(saved.map((count) => [count.rowId.slice(0, 32), count]));
  const groups = new Map<string, PickLine[]>();
  for (const { lines } of orders) {
    for (const line of lines) {
      const key = JSON.stringify([line.storageLocationId, productKey(line)]);
      const group = groups.get(key) ?? [];
      group.push(line);
      groups.set(key, group);
    }
  }
  const rows: ChannelPickRow[] = [];
  let quantity = 0,
    pickedQuantity = 0,
    shortageQuantity = 0;
  for (const [key, group] of groups) {
    const { allocation: first, evidenceVersion, ...product } = group[0]!;
    const allocations = [first, ...group.slice(1).map((line) => line.allocation)];
    const required = allocations.reduce((sum, entry) => sum + entry.quantity, 0);
    const refused = allocations.reduce((sum, entry) => sum + entry.refusedQuantity, 0);
    // Counts belong to this exact work, not to a SKU that may be picked again tomorrow.
    const work = createHash("sha256")
      .update(JSON.stringify([key, allocations]))
      .digest("hex")
      .slice(0, 32);
    const version = createHash("sha256")
      .update(JSON.stringify([product.condition, product.printing, product.language, evidenceVersion]))
      .digest("hex")
      .slice(0, 32);
    const rowId = work + version;
    // Preserve unchanged rows, but require a fresh count for a corrected or newly verified SKU.
    const posted = remaining.get(work);
    if (exact && posted && posted.rowId !== rowId) return { error: "rows_changed" };
    const previous = posted ?? base.get(work);
    const count = previous?.rowId === rowId ? previous : undefined;
    remaining.delete(work);
    const picked = count?.pickedQuantity ?? 0;
    const short = count?.shortageQuantity ?? refused;
    if (
      !Number.isSafeInteger(picked) ||
      picked < 0 ||
      !Number.isSafeInteger(short) ||
      short < refused ||
      picked + short > required ||
      !Number.isSafeInteger(quantity + required)
    )
      return null;
    rows.push({
      ...product,
      // Not part of the row's id: naming the set of a row already counted keeps its counts.
      setName: product.setName || null,
      number: product.number || null,
      blocker: variantBlock(product),
      rowId,
      orderReferences: [...new Set(allocations.map((allocation) => allocation.externalOrderReference))],
      allocations,
      shortage: short
        ? {
            reason: refused
              ? t("fulfillment.features.channelFulfillment.picks.refused")
              : t("fulfillment.features.channelFulfillment.picks.short"),
            nextAction: refused
              ? t("fulfillment.features.channelFulfillment.picks.inventory")
              : t("fulfillment.features.channelFulfillment.picks.recount"),
          }
        : null,
      quantity: required,
      refusedQuantity: refused,
      pickedQuantity: picked,
      shortageQuantity: short,
    });
    quantity += required;
    pickedQuantity += picked;
    shortageQuantity += short;
  }
  if (remaining.size || !quantity) return null;
  const blockedCount = rows.filter((row) => row.blocker).length;
  const status = blockedCount
    ? "blocked"
    : shortageQuantity
      ? "short"
      : pickedQuantity === quantity
        ? "picked"
        : pickedQuantity
          ? "picking"
          : "ready";
  return {
    status,
    blockedCount,
    nextAction:
      status === "blocked"
        ? t("fulfillment.features.channelFulfillment.picks.verify")
        : status === "short"
          ? t("fulfillment.features.channelFulfillment.picks.review")
          : status === "picked"
            ? t("fulfillment.features.channelFulfillment.picks.pack")
            : status === "picking"
              ? t("fulfillment.features.channelFulfillment.picks.continue")
              : t("fulfillment.features.channelFulfillment.picks.start"),
    orderCount: orders.length,
    packageCount: orders.length,
    rowCount: rows.length,
    remainingQuantity: quantity - pickedQuantity - shortageQuantity,
    quantity,
    pickedQuantity,
    shortageQuantity,
    readyToPack: status === "picked",
    sort,
    rows: rows.sort(compare(sort)),
  };
}
