import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { PRODUCT_ASSET_VARIANT_SPECS, type ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import type { CatalogAssetStoragePutInput } from "./asset-storage";
import {
  extractApprovedLorcanaImageEvidence,
  extractApprovedOnePieceImageEvidence,
  fillsItsFrame,
  normalizeLorcanaImageAsset,
  normalizePromotionImageAsset,
  normalizeProductAssetSet,
  prepareProductAssetSource,
  productAssetShape,
  selectApprovedLorcanaImageEvidence,
  sharpImageProcessor,
  type ProductAssetShape,
} from "./product-asset-normalization";

describe("product asset normalization", () => {
  it("reuses byte-identical prepared variants while preserving each item's storage and source policy", async () => {
    const sourceBody = await transparentPaddedCardImage();
    const preparedSource = await prepareProductAssetSource(sourceBody, "as-pictured");
    const puts: CatalogAssetStoragePutInput[][] = [[], [], []];
    const sets = [];
    for (const [index, storageBaseKey] of ["first", "first", "second"].entries()) {
      sets.push(
        await normalizeProductAssetSet({
          sourceBody,
          shape: "as-pictured",
          sourceContentType: "image/webp",
          sourceProviderKey: "tcgdex",
          sourceUrl: `https://assets.test/${storageBaseKey}`,
          storageBaseKey,
          generatedAt: "2026-05-20T00:00:00.000Z",
          ...(index === 0 ? {} : { preparedSource }),
          assetStorage: {
            async putObject(input) {
              puts[index].push(input);
              return { key: input.key, publicUrl: `https://assets.test/${input.key}` };
            },
          },
        }),
      );
    }
    expect(sets[0]).toEqual(sets[1]);
    expect(puts[0]).toEqual(puts[1]);
    expect(puts[2].map((put) => put.body)).toEqual(puts[0].map((put) => put.body));
    expect(sets[2].source.storageKey).toMatch(/^second\//);
    expect(sets[2].sourcePolicy.sourceUrlHash).not.toEqual(sets[0].sourcePolicy.sourceUrlHash);
    await expect(
      normalizeProductAssetSet({
        sourceBody: new Uint8Array([1]),
        shape: "as-pictured",
        sourceContentType: "image/webp",
        storageBaseKey: "wrong",
        generatedAt: "now",
        preparedSource,
        assetStorage: {
          async putObject() {
            throw new Error("must not store");
          },
        },
      }),
    ).rejects.toThrow("does not match");
    await expect(
      normalizeProductAssetSet({
        sourceBody,
        shape: "pokemon-card",
        sourceContentType: "image/webp",
        storageBaseKey: "wrong",
        generatedAt: "now",
        preparedSource,
        assetStorage: {
          async putObject() {
            throw new Error("must not store");
          },
        },
      }),
    ).rejects.toThrow("does not match");
  });
  describe("storing a picture", () => {
    const store = async (
      putObject: (input: CatalogAssetStoragePutInput) => Promise<{ key: string; publicUrl: string }>,
    ) =>
      normalizeProductAssetSet({
        sourceBody: await flatPicture(630, 880, "#f4c700"),
        shape: "pokemon-card",
        sourceContentType: "image/webp",
        storageBaseKey: "card",
        generatedAt: "2026-12-30T00:00:00.000Z",
        assetStorage: { putObject },
      });
    const stored = ({ key }: CatalogAssetStoragePutInput) => ({ key, publicUrl: `https://assets.test/${key}` });

    it("uploads the source and every size at once, and lists the sizes in their own order", async () => {
      const waiting: (() => void)[] = [];
      const picture = store(
        (input) =>
          new Promise((resolve) => {
            waiting.push(() => resolve(stored(input)));
          }),
      );
      await vi.waitFor(() => expect(waiting).toHaveLength(7));
      for (const finish of waiting.reverse()) finish();

      const { source, variants } = await picture;
      expect(source.storageKey).toMatch(/^card\/source-/);
      expect(variants.map(({ role, density }) => `${role} ${density}x`)).toEqual(
        PRODUCT_ASSET_VARIANT_SPECS.map(({ role, density }) => `${role} ${density}x`),
      );
      for (const variant of variants) {
        expect(variant.storageKey).toContain(`/${variant.role}-`);
        expect(variant.publicUrl).toBe(`https://assets.test/${variant.storageKey}`);
      }
    });

    it("has no picture until the last upload is stored", async () => {
      let finishLast = () => {};
      let uploads = 0;
      const settled = vi.fn();
      const picture = store((input) => {
        uploads += 1;
        if (uploads < 7) return Promise.resolve(stored(input));
        return new Promise((resolve) => {
          finishLast = () => resolve(stored(input));
        });
      });
      void picture.then(settled, settled);
      await vi.waitFor(() => expect(uploads).toBe(7));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).not.toHaveBeenCalled();
      finishLast();
      expect((await picture).variants).toHaveLength(6);
    });

    it.each([
      ["the source", /\/source-/],
      ["a size", /\/search-card-448w-/],
      ["every upload", /./],
    ])("fails the picture when %s is not stored, and leaves no failure unhandled", async (_, refused) => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        await expect(
          store(async (input) => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            if (refused.test(input.key)) throw new Error("not stored");
            return stored(input);
          }),
        ).rejects.toThrow("not stored");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });
  });
  it("preserves the source asset and trims transparent display padding before generating variants", async () => {
    const sourceBody = await transparentPaddedCardImage();
    const storedAssets: CatalogAssetStoragePutInput[] = [];

    const assetSet = await normalizeProductAssetSet({
      sourceBody,
      shape: "as-pictured",
      sourceContentType: "image/webp",
      sourceProviderKey: "tcgdex",
      sourceUrl: "https://assets.tcgdex.net/en/base/base1/004/high.webp",
      storageBaseKey: "catalog/items/cat_test/product-image",
      generatedAt: "2026-05-20T00:00:00.000Z",
      assetStorage: {
        async putObject(input) {
          storedAssets.push(input);
          return {
            key: input.key,
            publicUrl: `https://assets.chasesets.test/${input.key}`,
          };
        },
      },
    });

    expect(assetSet.source.width).toBe(120);
    expect(assetSet.source.height).toBe(200);
    expect(assetSet.sourcePolicy).toEqual({
      sourceProviderKey: "tcgdex",
      sourceUrlHost: "assets.tcgdex.net",
      sourceUrlHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourceContentType: "image/webp",
      approval: "catalog-owned-rehost-approved",
      rehostingBehavior: "store-source-and-webp-display-variants",
      retention: {
        policyKey: "catalog-product-image-retention-v1",
        retentionKind: "retain-while-referenced",
        previewRetentionDays: 90,
        takedownPath: "catalog-asset-takedown",
        removalSlaDays: 30,
      },
    });
    expect(storedAssets[0]?.body).toEqual(sourceBody);

    const thumbnail = assetSet.variants.find((variant) => variant.role === "thumbnail" && variant.density === 1);
    const searchCard = assetSet.variants.find((variant) => variant.role === "search-card" && variant.density === 1);

    expect(thumbnail).toEqual(
      expect.objectContaining({
        width: 96,
        height: 128,
      }),
    );
    expect(searchCard).toEqual(
      expect.objectContaining({
        width: 120,
        height: 160,
      }),
    );
    expect(searchCard?.width).not.toBe(224);
    expect(searchCard?.height).not.toBe(314);
    const storedSearchCard = storedAssets.find((asset) => asset.key.includes("search-card-224w-1x"));
    const searchCardMetadata = await sharp(storedSearchCard?.body).metadata();
    expect(searchCardMetadata.width).toBe(searchCard?.width);
    expect(searchCardMetadata.height).toBe(searchCard?.height);
    expect(searchCardMetadata.hasAlpha).toBe(true);
    expect(assetSet.variants.map((variant) => variant.storageKey)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/thumbnail-96w-1x-[a-f0-9]{12}-trim-alpha-v1-[a-f0-9]{12}\.webp$/),
        expect.stringMatching(/search-card-224w-1x-[a-f0-9]{12}-trim-alpha-v1-[a-f0-9]{12}\.webp$/),
        expect.stringMatching(/catalog-detail-480w-1x-[a-f0-9]{12}-trim-alpha-v1-[a-f0-9]{12}\.webp$/),
      ]),
    );
  });

  it("keeps every visible pixel of the trimmed source in the picture its sizes are made from", async () => {
    const softEdges = await sharp({
      create: { width: 300, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([
        {
          input: Buffer.from(
            '<svg width="200" height="260"><defs><radialGradient id="g"><stop offset="0" stop-color="#c33"/><stop offset="1" stop-color="#33c" stop-opacity="0"/></radialGradient></defs><rect width="200" height="260" fill="url(#g)"/></svg>',
          ),
        },
      ])
      .png()
      .toBuffer();

    for (const source of [softEdges, await transparentPaddedCardImage()]) await expectTrimmedPixels(source);
  });

  it.each([
    ["CMYK", () => drawnCard().toColourspace("cmyk").jpeg()],
    ["CMYK with its own profile", () => drawnCard().toColourspace("cmyk").withIccProfile("cmyk").jpeg()],
    ["Display P3", () => drawnCard().withIccProfile("p3").jpeg()],
    ["16-bit", () => drawnCard().toColourspace("rgb16").png()],
    ["grey", () => drawnCard().greyscale().toColourspace("b-w").png()],
  ])("reads a %s source as the 8-bit sRGB pixels its sizes were always made from", async (_, encode) => {
    await expectTrimmedPixels(await encode().toBuffer());
  });

  it("uses the first frame of an animated source", async () => {
    const frames = await Promise.all(["#a22", "#2a2"].map((color) => drawnCard(color).png().toBuffer()));
    const animated = await sharp(frames, { join: { animated: true } })
      .webp({ lossless: true })
      .toBuffer();
    expect((await sharp(animated).metadata()).pages).toBe(2);

    const { width, height, pixels } = await sharpImageProcessor.normalizeDisplaySource(animated, "pokemon-card");
    const [red, green] = pixels.subarray((Math.floor(height / 2) * width + 5) * 4);
    expect([width, height]).toEqual([630, 880]);
    expect(red).toBeGreaterThan(green!);
  });

  it("makes every size a WebP that carries nothing of its source but the picture", async () => {
    // A tagged orientation has never been applied to a Catalog picture, whose providers do not send one.
    const source = await drawnCard()
      .jpeg()
      .withIccProfile("p3")
      .withExif({ IFD0: { Copyright: "provider" } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await sharp(source).metadata()).toMatchObject({ orientation: 6, exif: expect.anything() });

    const { width, height, variants } = await prepareProductAssetSource(source, "pokemon-card");
    expect([width, height]).toEqual([630, 880]);
    expect(variants.map((variant) => [variant.width, variant.height])).toEqual([
      [96, 134],
      [192, 268],
      [224, 313],
      [448, 626],
      [480, 670],
      [630, 880],
    ]);
    for (const variant of variants) {
      const metadata = await sharp(variant.body).metadata();
      expect(metadata).toMatchObject({ format: "webp", width: variant.width, height: variant.height, space: "srgb" });
      expect([metadata.exif, metadata.icc, metadata.xmp, metadata.orientation]).toEqual(Array(4).fill(undefined));
      const { data } = await sharp(variant.body).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const alpha = (x: number, y: number) => data[(y * variant.width + x) * 4 + 3];
      const [right, bottom] = [variant.width - 1, variant.height - 1];
      expect([alpha(0, 0), alpha(right, 0), alpha(0, bottom), alpha(right, bottom)]).toEqual([0, 0, 0, 0]);
      expect(alpha(right >> 1, bottom >> 1)).toBe(255);
    }
  });

  it("makes sizes that look like the source at that size", async () => {
    const border = "#f4c700";
    const source = await drawnCard(border).png().toBuffer();
    const { variants } = await prepareProductAssetSource(source, "pokemon-card");
    for (const { body, width, height } of variants) {
      const actual = await sharp(body).flatten({ background: border }).removeAlpha().raw().toBuffer();
      const expected = await sharp(source).resize(width, height).removeAlpha().raw().toBuffer();
      let squares = 0;
      for (const [at, value] of expected.entries()) squares += (value - actual[at]!) ** 2;
      const signalToNoise = 10 * Math.log10((255 ** 2 * expected.length) / squares);
      expect(signalToNoise, `${width} wide`).toBeGreaterThan(28);
    }
  });

  it("gives other pixels of the same source other file names", async () => {
    const source = await drawnCard().png().toBuffer();
    const [card, again, asPictured] = [
      await prepareProductAssetSource(source, "pokemon-card"),
      await prepareProductAssetSource(source, "pokemon-card"),
      await prepareProductAssetSource(source, "as-pictured"),
    ];
    expect(again.displayHash).toBe(card.displayHash);
    expect(asPictured.sourceHash).toBe(card.sourceHash);
    expect(asPictured.displayHash).not.toBe(card.displayHash);
  });

  it("cuts a card's corners as the real card's are, and keeps its whole border", async () => {
    const source = await flatPicture(630, 880, "#f4c700", '<rect x="40" y="60" width="550" height="740" fill="#639"/>');
    const picture = await displayPixels(source, "pokemon-card");

    expect([picture.width, picture.height]).toEqual([630, 880]);
    for (const [x, y] of [
      [0, 0],
      [629, 0],
      [0, 879],
      [629, 879],
    ] as const) {
      expect(picture.alpha(x, y)).toBe(0);
    }
    expect(picture.cornerRadii().map((radius) => Math.round(radius))).toEqual([31, 31, 31, 31]);
    expect([picture.alpha(315, 0), picture.alpha(0, 440), picture.alpha(33, 33)]).toEqual([255, 255, 255]);
  });

  it("skips the trim of transparent padding only where that trim would cut nothing", async () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 16807) % 2147483647) % below;
    for (let round = 0; round < 60; round += 1) {
      const [width, height, channels] = [3 + random(24), 3 + random(24), 4] as const;
      const frame = { width, height, channels };
      const pixels = Buffer.from(Array.from({ length: width * height * 4 }, () => random(256)));
      const alphaAt = (x: number, y: number) => (y * width + x) * 4 + 3;
      // The least that qualifies: nothing but the middle of each edge is there.
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) pixels[alphaAt(x, y)] = 0;
      const [middleX, middleY] = [Math.floor((width - 3) / 2), Math.floor((height - 3) / 2)];
      const blocks = [
        [middleX, 0],
        [middleX, height - 3],
        [0, middleY],
        [width - 3, middleY],
      ] as const;
      for (const [left, top] of blocks)
        for (let at = 0; at < 9; at += 1) pixels[alphaAt(left + (at % 3), top + Math.floor(at / 3))] = 255;

      expect(fillsItsFrame(pixels, frame)).toBe(true);
      const { data, info } = await sharp(pixels, { raw: frame })
        .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 8 })
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect([info.width, info.height, info.channels, data.equals(pixels)]).toEqual([width, height, 4, true]);

      const [left, top] = blocks[round % 4]!;
      pixels[alphaAt(left + random(3), top + random(3))] = 254;
      expect(fillsItsFrame(pixels, frame)).toBe(false);
    }
    expect(fillsItsFrame(new Uint8Array(2 * 9 * 4).fill(255), { width: 2, height: 9, channels: 4 })).toBe(false);
  });

  it("keeps a black border, which a picture without an alpha channel also has", async () => {
    const drawn = '<rect x="30" y="30" width="570" height="820" fill="#c62"/>';
    const opaque = await sharp(await flatPicture(630, 880, "#000", drawn))
      .removeAlpha()
      .webp({ lossless: true });
    const source = new Uint8Array(await opaque.toBuffer());
    expect((await sharp(source).metadata()).hasAlpha).toBe(false);
    const picture = await displayPixels(source, "magic-card-print");
    expect([picture.width, picture.height]).toEqual([630, 880]);
    expect(picture.cornerRadii().map((radius) => Math.round(radius))).toEqual([27, 27, 27, 27]);
  });

  it("cuts a sideways card by its short side", async () => {
    const picture = await displayPixels(await flatPicture(880, 630, "#111"), "pokemon-card");
    expect(picture.cornerRadii().map((radius) => Math.round(radius))).toEqual([31, 31, 31, 31]);
  });

  it("leaves the corners a card's picture already has", async () => {
    const source = await flatPicture(630, 880, "none", '<rect width="630" height="880" rx="40" fill="#396"/>');
    const [expected, actual] = [
      await displayPixels(source, "as-pictured"),
      await displayPixels(source, "pokemon-card"),
    ];
    expect(actual.cornerRadii()).toEqual(expected.cornerRadii());
  });

  it.each([
    ["transparent", "none"],
    ["white", "#fff"],
  ])("finds a card on a square %s ground", async (_, ground) => {
    const card = '<rect x="185" y="60" width="630" height="880" fill="#a22"/>';
    const picture = await displayPixels(await flatPicture(1000, 1000, ground, card), "pokemon-card");
    expect([picture.width, picture.height, picture.alpha(0, 0)]).toEqual([630, 880, 0]);
  });

  it("does not cut a card picture of another shape, or anything that is not a card", async () => {
    const square = await flatPicture(600, 600, "#a22", '<rect x="100" y="100" width="400" height="400" fill="#fff"/>');
    expect((await displayPixels(square, "pokemon-card")).alpha(0, 0)).toBe(255);
    const sealed = await flatPicture(630, 880, "#a22", '<rect x="100" y="100" width="400" height="400" fill="#fff"/>');
    expect((await displayPixels(sealed, "as-pictured")).alpha(0, 0)).toBe(255);
  });

  it.each([
    ["pokemon-card", 630, 880, 31],
    ["one-piece-card-print", 630, 880, 31],
    ["magic-card-print", 630, 880, 27],
    ["lorcana-card-print", 630, 880, 27],
    ["yugioh-card-print", 590, 860, 15],
  ] as const)("rounds a %s as much as the real card", async (kind, width, height, radius) => {
    const picture = await displayPixels(await flatPicture(width, height, "#223"), productAssetShape(kind));
    for (const measured of picture.cornerRadii()) expect(Math.abs(measured - radius)).toBeLessThan(0.6);
  });

  it("cuts nothing that is not a single card", () => {
    for (const kind of [
      "pokemon-sealed-product",
      "magic-sealed-product",
      "lorcana-sealed-product",
      "one-piece-sealed-product",
      "yugioh-sealed-product",
    ] as const)
      expect(productAssetShape(kind)).toBe("as-pictured");
  });

  it("names a card's cut pictures apart from the ones made before", async () => {
    const assetSet = await normalizeProductAssetSet({
      sourceBody: await flatPicture(630, 880, "#f4c700"),
      shape: "pokemon-card",
      sourceContentType: "image/webp",
      storageBaseKey: "card",
      generatedAt: "2026-12-27T00:00:00.000Z",
      assetStorage: {
        async putObject({ key }) {
          return { key, publicUrl: `https://assets.test/${key}` };
        },
      },
    });
    expect(assetSet.source.storageKey).toMatch(/^card\/source-[a-f0-9]{12}\.webp$/);
    expect(assetSet.variants).toHaveLength(6);
    for (const variant of assetSet.variants) expect(variant.storageKey).toMatch(/-card-shape-v1-[a-f0-9]{12}\.webp$/);
  });

  it("extracts approved current One Piece image URLs without duplicates", () => {
    const result = extractApprovedOnePieceImageEvidence({
      providerKey: "tcgplayer",
      imageUrls: [
        "https://tcgplayer-cdn.tcgplayer.com/product/987650_200w.jpg",
        "https://tcgplayer-cdn.tcgplayer.com/product/987650_200w.jpg",
        "http://tcgplayer-cdn.tcgplayer.com/product/987650_insecure.jpg",
      ],
    });

    expect(result).toEqual({
      status: "current",
      imageUrls: ["https://tcgplayer-cdn.tcgplayer.com/product/987650_200w.jpg"],
      diagnostics: [],
      retentionPolicy: expect.objectContaining({
        policyKey: "catalog-product-image-retention-v1",
        retentionKind: "retain-while-referenced",
      }),
    });
  });

  it("records missing One Piece images as review diagnostics instead of retained payloads", () => {
    const result = extractApprovedOnePieceImageEvidence({
      providerKey: "scrydex",
      imageUrls: [],
    });

    expect(result.status).toBe("missing");
    expect(result.imageUrls).toEqual([]);
    expect(result.diagnostics).toEqual(["scrydex did not provide approved One Piece image URI evidence."]);
  });

  it("excludes unapproved One Piece comparison image sources", () => {
    const result = extractApprovedOnePieceImageEvidence({
      providerKey: "bandai-official",
      imageUrls: ["https://www.bandai.example/one-piece/card-image.jpg"],
    });

    expect(result.status).toBe("unapproved");
    expect(result.imageUrls).toEqual([]);
    expect(result.diagnostics).toEqual([
      "Provider 'bandai-official' is not approved for retained One Piece image evidence.",
    ]);
  });

  it("selects Lorcana image evidence by approved provider precedence", () => {
    const result = selectApprovedLorcanaImageEvidence([
      {
        providerKey: "tcgplayer",
        imageUrls: ["https://tcgplayer-cdn.tcgplayer.com/product/1005010_200w.jpg"],
      },
      {
        providerKey: "scrydex",
        imageUrls: ["https://images.scrydex.example/lorcana/tfc-041.png"],
      },
      {
        providerKey: "lorcanajson",
        imageUrls: ["https://images.lorcanajson.org/cards/en/1/041.webp"],
      },
    ]);

    expect(result).toMatchObject({
      status: "current",
      providerKey: "lorcanajson",
      imageUrls: ["https://images.lorcanajson.org/cards/en/1/041.webp"],
    });
  });

  it.each([
    ["lorcanajson", "https://tcgplayer-cdn.tcgplayer.com/product/1005010_200w.jpg"],
    ["lorcanajson", "https://cards.lorcast.io/synthetic.avif"],
    ["lorcast", "https://synthetic.invalid/card.webp"],
    ["scrydex", "https://images.scrydex.com.synthetic.invalid/card"],
    ["tcgplayer", "https://tcgplayer-cdn.tcgplayer.com/product/1005010_200w.jpg"],
  ])("never asks for a Lorcana picture of %s at %s", async (providerKey, url) => {
    expect(extractApprovedLorcanaImageEvidence({ providerKey, imageUrls: [url] })).toMatchObject({
      status: "unapproved",
      imageUrls: [],
      diagnostics: [`${providerKey} provided no Lorcana image URI on a known picture host.`],
    });
    const fetcher = vi.fn<typeof fetch>();
    const putObject = vi.fn();
    await expect(
      normalizeLorcanaImageAsset({
        findExisting: () => null,
        shape: "lorcana-card-print",
        providerKey,
        imageUrls: [url],
        observedAt: "2026-06-23T00:00:00.000Z",
        storageBaseKey: "synthetic",
        fetcher,
        assetStorage: { putObject },
      }),
    ).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(putObject).not.toHaveBeenCalled();
  });

  it("passes over a Lorcana address it does not know for one it does", () => {
    const known = "https://images.lorcanajson.org/cards/en/1/041.webp";
    expect(
      extractApprovedLorcanaImageEvidence({
        providerKey: "LorcanaJSON",
        imageUrls: ["https://tcgplayer-cdn.tcgplayer.com/product/1005010_200w.jpg", ` ${known} `],
      }),
    ).toMatchObject({ status: "current", imageUrls: [known], diagnostics: [] });
  });

  it.each([
    ["scryfall", "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg"],
    ["ygoprodeck", "https://synthetic.invalid/card.jpg"],
    ["tcgplayer", "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg"],
  ])("never asks for a promoted picture of %s at %s", async (providerKey, sourceUrl) => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      normalizePromotionImageAsset({
        shape: "as-pictured",
        providerKey,
        sourceUrl,
        observedAt: "2026-06-23T00:00:00.000Z",
        storageBaseKey: "synthetic",
        fetcher,
        assetStorage: { putObject: vi.fn() },
        findExisting: () => null,
      }),
    ).rejects.toMatchObject({ name: "PictureHostRefusedError" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  describe.each(["ygoprodeck", "ygojson"])("a %s picture whose host moved it", (providerKey) => {
    const sourceUrl = "https://ms.yugipedia.com//2/2c/synthetic.png";
    const moved = "https://img.yugipedia.com/2/2c/synthetic.png";
    const normalize = (fetcher: typeof fetch) =>
      normalizePromotionImageAsset({
        shape: "as-pictured",
        providerKey,
        sourceUrl,
        observedAt: "2027-01-02T00:00:00.000Z",
        storageBaseKey: "synthetic",
        fetcher,
        assetStorage: { putObject: async ({ key }) => ({ key, publicUrl: `https://assets.test/${key}` }) },
        findExisting: () => null,
      });
    const redirect = (location: string) => new Response(null, { status: 301, headers: { location } });

    it("is read from the other host Catalog knows", async () => {
      const body = copyToArrayBuffer(await transparentPaddedCardImage());
      const fetcher = vi.fn<typeof fetch>(async (input) =>
        String(input) === sourceUrl
          ? redirect(moved)
          : new Response(body, { status: 200, headers: { "content-type": "image/png" } }),
      );
      const picture = await normalize(fetcher);
      expect(picture.variants.length).toBeGreaterThan(0);
      expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([sourceUrl, moved]);
      for (const [, init] of fetcher.mock.calls) {
        expect(init).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
        expect(new Headers(init?.headers).get("User-Agent")).toMatch(/^ChaseSets\//);
      }
    });

    it.each([
      ["leads to a host Catalog does not know", "https://synthetic.invalid/card.png", 1],
      ["never stops leading on", sourceUrl, 4],
    ])("is refused when its address %s", async (_label, location, asked) => {
      const fetcher = vi.fn<typeof fetch>(async () => redirect(location));
      await expect(normalize(fetcher)).rejects.toMatchObject({
        name: "BoundedHttpObjectError",
        code: "redirect-refused",
      });
      expect(fetcher).toHaveBeenCalledTimes(asked);
    });
  });

  it("records missing Lorcana images as review diagnostics instead of retained payloads", () => {
    const result = extractApprovedLorcanaImageEvidence({
      providerKey: "lorcast",
      imageUrls: [],
    });

    expect(result.status).toBe("missing");
    expect(result.imageUrls).toEqual([]);
    expect(result.diagnostics).toEqual(["lorcast did not provide approved Lorcana image URI evidence."]);
  });

  it("excludes official Lorcana validation images from retained image evidence", () => {
    const result = extractApprovedLorcanaImageEvidence({
      providerKey: "ravensburger-lorcana-official",
      imageUrls: ["https://www.ravensburger.example/lorcana/card-image.jpg"],
    });

    expect(result.status).toBe("unapproved");
    expect(result.imageUrls).toEqual([]);
    expect(result.diagnostics).toEqual([
      "Provider 'ravensburger-lorcana-official' is not approved for retained Lorcana image evidence.",
    ]);
  });

  it("mirrors approved Lorcana provider images into Catalog-owned Product Asset Sets", async () => {
    const sourceBody = await transparentPaddedCardImage();
    const storedAssets: CatalogAssetStoragePutInput[] = [];

    const assetSet = await normalizeLorcanaImageAsset({
      findExisting: () => null,
      shape: "pokemon-card",
      providerKey: "lorcanajson",
      imageUrls: ["https://images.lorcanajson.org/cards/en/1/041.webp"],
      observedAt: "2026-06-23T00:00:00.000Z",
      storageBaseKey: "catalog/items/cat_lorcana/product-image",
      fetcher: async (input) =>
        new Response(copyToArrayBuffer(sourceBody), {
          status: 200,
          headers: { "content-type": "image/webp" },
        }),
      assetStorage: {
        async putObject(input) {
          storedAssets.push(input);
          return {
            key: input.key,
            publicUrl: `https://assets.chasesets.test/${input.key}`,
          };
        },
      },
    });

    expect(assetSet?.sourcePolicy).toEqual(
      expect.objectContaining({
        sourceProviderKey: "lorcanajson",
        sourceUrlHost: "images.lorcanajson.org",
        sourceUrlHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        sourceContentType: "image/webp",
      }),
    );
    expect(assetSet?.variants.map((variant) => variant.publicUrl)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("https://assets.chasesets.test/catalog/items/cat_lorcana/product-image/thumbnail"),
        expect.stringContaining("https://assets.chasesets.test/catalog/items/cat_lorcana/product-image/catalog-detail"),
      ]),
    );
    expect(storedAssets).toHaveLength(7);
    expect(JSON.stringify(assetSet)).not.toContain("https://images.lorcanajson.org/cards/en/1/041.webp");
  });

  describe.each([
    ["Yu-Gi-Oh!", "yugioh-card-print", "ygoprodeck", "https://images.ygoprodeck.com/images/cards/1.jpg"],
    ["Lorcana", "lorcana-card-print", "lorcanajson", "https://images.lorcanajson.org/cards/en/1/041.jpg"],
  ] as const)("a %s picture the Item may have already", (_game, shape, providerKey, url) => {
    const observedAt = "2026-12-31T00:00:00.000Z";
    const storageBaseKey = "synthetic";
    const sha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

    async function normalize(received: Uint8Array, known: readonly ProductAssetSet[]) {
      const puts: CatalogAssetStoragePutInput[] = [];
      const input = {
        shape,
        providerKey,
        observedAt,
        storageBaseKey,
        fetcher: async () =>
          new Response(copyToArrayBuffer(received), { status: 200, headers: { "content-type": "image/jpeg" } }),
        assetStorage: {
          putObject: async (put: CatalogAssetStoragePutInput) => {
            puts.push(put);
            return { key: put.key, publicUrl: `https://assets.test/${put.key}` };
          },
        },
        findExisting: (hash: string) => known.find(({ sourceHash }) => sourceHash === hash) ?? null,
      };
      const picture =
        shape === "lorcana-card-print"
          ? await normalizeLorcanaImageAsset({ ...input, imageUrls: [url] })
          : await normalizePromotionImageAsset({ ...input, sourceUrl: url });
      return { picture: picture!, puts };
    }

    it("keeps the picture whose source was encoded, and stores nothing", async () => {
      const received = new Uint8Array(await drawnCard().jpeg().toBuffer());
      const first = await normalize(received, []);
      expect(first.puts).toHaveLength(7);
      expect(first.picture.sourceHash).toBe(sha256(await sharp(received).webp({ quality: 100 }).toBuffer()));

      const again = await normalize(received, [first.picture]);

      expect(again.picture).toBe(first.picture);
      expect(again.puts).toEqual([]);
    });

    it("keeps the picture whose source is the received file, and stores nothing", async () => {
      const received = new Uint8Array(await drawnCard().jpeg().toBuffer());
      const { picture } = await normalize(received, []);
      const asReceived = { ...picture, sourceHash: sha256(received) };

      const again = await normalize(received, [asReceived]);

      expect(again.picture).toBe(asReceived);
      expect(again.puts).toEqual([]);
    });

    it("makes another picture when the received file shows something else", async () => {
      const { picture } = await normalize(new Uint8Array(await drawnCard().jpeg().toBuffer()), []);

      const other = await normalize(new Uint8Array(await drawnCard("#224488").jpeg().toBuffer()), [picture]);

      expect(other.picture.sourceHash).not.toBe(picture.sourceHash);
      expect(other.puts).toHaveLength(7);
    });
  });

  it("stops waiting for a Lorcana picture that does not arrive in time", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const picture = normalizeLorcanaImageAsset({
      findExisting: () => null,
      shape: "pokemon-card",
      providerKey: "lorcanajson",
      imageUrls: ["https://images.lorcanajson.org/cards/en/1/041.webp"],
      observedAt: "2026-06-23T00:00:00.000Z",
      storageBaseKey: "catalog/items/cat_lorcana/product-image",
      fetcher: (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error("the request has no time limit"));
          signal.addEventListener("abort", () => reject(signal.reason as Error));
        }),
      assetStorage: { putObject: async ({ key }) => ({ key, publicUrl: `https://synthetic.invalid/${key}` }) },
    });
    limit.abort(new DOMException("The operation timed out.", "TimeoutError"));

    await expect(picture).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    timeout.mockRestore();
  });
});

async function flatPicture(width: number, height: number, ground: string, drawn = ""): Promise<Uint8Array> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${ground}"/>${drawn}</svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).webp({ lossless: true }).toBuffer());
}

/** A card with a border, a colored ground, a gradient and lettering. */
function drawnCard(border = "#f4c700") {
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="630" height="880"><defs><linearGradient id="g" x2="1" y2="1"><stop offset="0" stop-color="#39c"/><stop offset="1" stop-color="#c36"/></linearGradient></defs><rect width="630" height="880" fill="${border}"/><rect x="40" y="110" width="550" height="400" fill="url(#g)"/><circle cx="250" cy="300" r="120" fill="#fd8" stroke="#222" stroke-width="6"/><rect x="40" y="540" width="550" height="290" fill="#eee"/><path d="M70 600h380M70 650h440M70 700h300" stroke="#222" stroke-width="12"/></svg>`,
    ),
  ).removeAlpha();
}

/** Compares with the pixels an encoder is given, which is where sharp converts a source to 8-bit sRGB. */
async function expectTrimmedPixels(source: Uint8Array): Promise<void> {
  const encoded = await sharp(source)
    .ensureAlpha()
    .trim({ threshold: 8 })
    .webp({ lossless: true, effort: 0 })
    .toBuffer();
  const expected = await sharp(encoded).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const actual = await sharpImageProcessor.normalizeDisplaySource(source, "as-pictured");

  expect([actual.width, actual.height, actual.channels]).toEqual([expected.info.width, expected.info.height, 4]);
  expect(actual.pixels).toHaveLength(expected.data.length);
  let changed = 0;
  for (let at = 0; at < expected.data.length; at += 4) {
    const invisible = expected.data[at + 3] === 0 && actual.pixels[at + 3] === 0;
    if (!invisible && !expected.data.subarray(at, at + 4).equals(actual.pixels.subarray(at, at + 4))) changed++;
  }
  expect(changed).toBe(0);
}

async function displayPixels(source: Uint8Array, shape: ProductAssetShape) {
  const { pixels, width, height, channels } = await sharpImageProcessor.normalizeDisplaySource(source, shape);
  expect(channels).toBe(4);
  const alpha = (x: number, y: number) => pixels[(y * width + x) * 4 + 3]!;
  // What a round corner leaves empty of its square is (1 - pi / 4) r^2.
  const radius = (right: boolean, bottom: boolean) => {
    let empty = 0;
    for (let y = 0; y < 60; y++)
      for (let x = 0; x < 60; x++) empty += 1 - alpha(right ? width - 1 - x : x, bottom ? height - 1 - y : y) / 255;
    return Math.sqrt(empty / (1 - Math.PI / 4));
  };
  const cornerRadii = () => [radius(false, false), radius(true, false), radius(false, true), radius(true, true)];
  return { width, height, alpha, cornerRadii };
}

async function transparentPaddedCardImage(): Promise<Uint8Array> {
  const cardBody = await sharp(
    Buffer.from(`
    <svg width="120" height="160" viewBox="0 0 120 160" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="0" width="120" height="160" rx="10" ry="10" fill="rgb(210,40,68)" />
    </svg>
  `),
  )
    .webp()
    .toBuffer();

  const source = await sharp({
    create: {
      width: 120,
      height: 200,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: cardBody, top: 20, left: 0 }])
    .webp()
    .toBuffer();

  return new Uint8Array(source);
}

function copyToArrayBuffer(source: Uint8Array): ArrayBuffer {
  const body = new ArrayBuffer(source.byteLength);
  new Uint8Array(body).set(source);
  return body;
}
