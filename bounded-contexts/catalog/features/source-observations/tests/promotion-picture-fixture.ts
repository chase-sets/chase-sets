import sharp from "sharp";
import { afterEach, vi } from "vitest";
import type { CatalogAssetStorage } from "../api/seeding/asset-storage";
import { sharpImageProcessor } from "../api/seeding/product-asset-normalization";

/** The provider's pictures and the file storage of a promotion, for tests that promote a card with its picture. */
export function usePromotionPictures() {
  const files = new Set<string>();
  const storage: CatalogAssetStorage = {
    putObject: async ({ key }) => {
      files.add(key);
      return { key, publicUrl: `https://synthetic.invalid/${key}` };
    },
    getObject: async () => null,
  };

  afterEach(() => {
    files.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The provider answers with a card of this color. */
  async function serve(color: string) {
    const card = await sharp({ create: { width: 252, height: 352, channels: 3, background: color } })
      .webp()
      .toBuffer();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(card), { headers: { "content-type": "image/webp" } })),
    );
  }

  /** Until the returned function is called, sizes get other names than now, as from a release that made them otherwise. */
  function otherNames() {
    const current = sharpImageProcessor.normalizeDisplaySource;
    const spy = vi.spyOn(sharpImageProcessor, "normalizeDisplaySource").mockImplementation(async (body, shape) => {
      const picture = await current(body, shape);
      const pixels = Uint8Array.from(picture.pixels);
      pixels[pixels.length >> 1]! ^= 1;
      return { ...picture, pixels };
    });
    return () => spy.mockRestore();
  }

  return { files, storage, serve, otherNames };
}
