import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductAssetSet } from "../../../support/runtime-support/product-assets";
import { normalizePromotionProductAssetSet } from "./source-observation-promotion-execution";

type Input = Parameters<typeof normalizePromotionProductAssetSet>[0];

afterEach(() => vi.unstubAllGlobals());

describe("the picture of a promotion that goes on with an unfinished plan", () => {
  it.each([
    ["yugioh-card-print", "ygoprodeck", "https://images.ygoprodeck.com/images/cards/1.jpg"],
    ["lorcana-card-print", "lorcanajson", "https://images.lorcanajson.org/cards/en/1/041.jpg"],
  ])("is the plan's own for a %s, even when the Item has another one", async (kind, providerKey, url) => {
    const card = await sharp({ create: { width: 630, height: 880, channels: 3, background: "#884422" } })
      .jpeg()
      .toBuffer();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(card), { headers: { "content-type": "image/jpeg" } })),
    );
    const putObject = vi.fn(async ({ key }: { key: string }) => ({ key, publicUrl: `https://assets.test/${key}` }));
    const asked: string[] = [];
    const planned = { kind: "product-image", sourceHash: "planned" } as ProductAssetSet;

    const picture = await normalizePromotionProductAssetSet({
      deps: { assetStorage: { putObject } },
      catalogItemId: "cat_synthetic",
      normalized: { kind, imageUrls: [url] },
      providerKey,
      providerProfile: {},
      observedAt: "2026-12-31T00:00:00.000Z",
      currentProductAssetSets: [{ kind: "product-image", sourceHash: "other" }],
      findPlanned: (sourceHash: string) => {
        asked.push(sourceHash);
        return asked.length === 2 ? planned : null;
      },
    } as unknown as Input);

    expect(picture).toBe(planned);
    // Once for the file as it was received and once for its encoded copy.
    expect(new Set(asked).size).toBe(2);
    expect(putObject).not.toHaveBeenCalled();
  });
});
