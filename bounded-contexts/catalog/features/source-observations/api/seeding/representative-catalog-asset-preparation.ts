import { createHash } from "node:crypto";
import type { RepresentativeCatalogProductAssetSource } from "../source-observation-runtime-contracts";
import {
  prepareProductAssetSource,
  type PreparedProductAssetSource,
  type ProductAssetShape,
} from "./product-asset-normalization";

export const REPRESENTATIVE_CATALOG_ASSET_CONCURRENCY = 4;
const MAX_BATCH_SOURCE_BYTES = REPRESENTATIVE_CATALOG_ASSET_CONCURRENCY * 50 * 1024 * 1024;

export type RepresentativeCatalogPictureSource = RepresentativeCatalogProductAssetSource &
  Readonly<{ shape: ProductAssetShape }>;

/** One source can be a card in one place and any picture in another, so its bytes alone do not name its sizes. */
export function preparedPictureKey({
  shape,
  sourceHash,
}: Pick<RepresentativeCatalogPictureSource, "shape" | "sourceHash">): string {
  return `${shape} ${sourceHash}`;
}

export function createRepresentativeCatalogAssetPreparation(prepareSource = prepareProductAssetSource) {
  const sources = new Map<string, Promise<PreparedProductAssetSource>>();
  return async (batch: readonly RepresentativeCatalogPictureSource[], signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (
      batch.length > REPRESENTATIVE_CATALOG_ASSET_CONCURRENCY ||
      batch.reduce((bytes, source) => bytes + source.body.byteLength, 0) > MAX_BATCH_SOURCE_BYTES
    ) {
      throw new Error("Representative Catalog asset preparation batch exceeds its bound.");
    }
    const settled = await Promise.allSettled(
      batch.map(async (source) => {
        const hash = `sha256:${createHash("sha256").update(source.body).digest("hex")}`;
        if (hash !== source.sourceHash) throw new Error("Representative Catalog asset source hash mismatch.");
        const key = preparedPictureKey(source);
        let prepared = sources.get(key);
        if (!prepared) {
          prepared = prepareSource(source.body, source.shape);
          sources.set(key, prepared);
        }
        return [key, await prepared] as const;
      }),
    );
    const prepared = new Map<string, PreparedProductAssetSource>();
    signal?.throwIfAborted();
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
      prepared.set(...result.value);
    }
    return prepared;
  };
}
