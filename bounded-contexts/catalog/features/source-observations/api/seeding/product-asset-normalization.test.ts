import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { CatalogAssetStoragePutInput } from "./asset-storage";
import {
  extractApprovedLorcanaImageEvidence,
  extractApprovedOnePieceImageEvidence,
  normalizeLorcanaImageAsset,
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
    const pixels = (image: ReturnType<typeof sharp>) => image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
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

    for (const source of [softEdges, await transparentPaddedCardImage()]) {
      const expected = await pixels(sharp(source).ensureAlpha().trim({ threshold: 8 }));
      const actual = await pixels(sharp(await sharpImageProcessor.normalizeDisplaySource(source, "as-pictured")));

      expect([actual.info.width, actual.info.height]).toEqual([expected.info.width, expected.info.height]);
      let changed = 0;
      for (let at = 0; at < expected.data.length; at += 4) {
        const invisible = expected.data[at + 3] === 0 && actual.data[at + 3] === 0;
        if (!invisible && !expected.data.subarray(at, at + 4).equals(actual.data.subarray(at, at + 4))) changed++;
      }
      expect(changed).toBe(0);
    }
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
});

async function flatPicture(width: number, height: number, ground: string, drawn = ""): Promise<Uint8Array> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${ground}"/>${drawn}</svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).webp({ lossless: true }).toBuffer());
}

async function displayPixels(source: Uint8Array, shape: ProductAssetShape) {
  const body = await sharpImageProcessor.normalizeDisplaySource(source, shape);
  const { data, info } = await sharp(body).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const alpha = (x: number, y: number) => data[(y * width + x) * 4 + 3]!;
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
