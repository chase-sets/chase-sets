import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { listingErrorResponse } from "./listing-errors";
import { listingPhotoPublicUrl, listingPhotoStorageBaseKey } from "../domain/listing-photo-urls";
import { normalizeListingPhoto, type ListingPhotoImageProcessor } from "./listing-photo-normalization";

function normalize(sourceBody: Uint8Array, imageProcessor?: ListingPhotoImageProcessor) {
  const stored: string[] = [];
  const photo = normalizeListingPhoto({
    sourceBody,
    storageBaseKey: "marketplace/listings/lst_1/lpho_1",
    photoId: "lpho_1",
    originalFilename: "broken.jpg",
    altText: null,
    sortOrder: 0,
    generatedAt: "2026-05-21T00:00:00.000Z",
    photoStorage: {
      async putObject(input) {
        stored.push(input.key);
        return { key: input.key, publicUrl: `https://assets.test/${input.key}` };
      },
    },
    ...(imageProcessor ? { imageProcessor } : {}),
  });
  return { photo, stored };
}

// A 1x1 PNG: it decodes, but trimming leaves no pixels.
const onePixelPng = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

/** A card-like picture: a plain border that trims away, then soft shapes with camera-like noise and some alpha. */
async function picture(format: "jpeg" | "png") {
  const [width, height, border] = [420, 560, 20];
  const pixels = Buffer.alloc(width * height * 4, 255);
  let state = 0x7766;
  for (let y = border; y < height - border; y++) {
    for (let x = border; x < width - border; x++) {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      const noise = (state >>> 28) - 8;
      const offset = (y * width + x) * 4;
      pixels[offset] = 110 + 70 * Math.sin(x / 31) + noise;
      pixels[offset + 1] = 100 + 60 * Math.sin(y / 23) + noise;
      pixels[offset + 2] = 90 + 50 * Math.sin((x + y) / 41) + noise;
      if (format === "png" && x > 300) pixels[offset + 3] = 128;
    }
  }
  const image = sharp(pixels, { raw: { width, height, channels: 4 } });
  return new Uint8Array(await (format === "jpeg" ? image.jpeg({ quality: 90 }) : image.png()).toBuffer());
}

function assetStorage(putObject: (key: string, body: Uint8Array) => Promise<void>) {
  return {
    async putObject(input: Readonly<{ key: string; body: Uint8Array }>) {
      await putObject(input.key, input.body);
      return { key: input.key, publicUrl: `https://assets.test/${input.key}` };
    },
  };
}

const upload = {
  storageBaseKey: "marketplace/listings/lst_1/lpho_1",
  photoId: "lpho_1",
  originalFilename: "front.jpg",
  altText: null,
  sortOrder: 0,
  generatedAt: "2026-05-21T00:00:00.000Z",
};

describe("listingPhotoStorageBaseKey", () => {
  it("keys a Listing photo by its Listing and photo ids alone", () => {
    expect(listingPhotoStorageBaseKey("lst_1", "lpho_1")).toBe("marketplace/listings/lst_1/lpho_1");
  });
});

describe("normalizeListingPhoto", () => {
  it("stores normalized WebP listing photo variants under the listing photo key", async () => {
    const stored: { key: string; contentType: string; body: Uint8Array }[] = [];
    const photo = await normalizeListingPhoto({
      sourceBody: new Uint8Array([1, 2, 3]),
      storageBaseKey: "marketplace/listings/lst_1/lpho_1",
      photoId: "lpho_1",
      originalFilename: "front.png",
      altText: "Front",
      sortOrder: 0,
      generatedAt: "2026-05-21T00:00:00.000Z",
      photoStorage: {
        async putObject(input) {
          stored.push({
            key: input.key,
            contentType: input.contentType,
            body: input.body,
          });

          return {
            key: input.key,
            publicUrl: `https://assets.test/${input.key}`,
          };
        },
      },
      imageProcessor: {
        async metadata() {
          return { width: 600, height: 840 };
        },
        async normalizeDisplaySource() {
          return new Uint8Array([4, 5, 6]);
        },
        async resizeToWebp(input) {
          return {
            body: new Uint8Array([input.width % 255, input.quality]),
            width: input.width,
            height: Math.round(input.width * 1.4),
          };
        },
      },
    });

    expect(photo).toMatchObject({
      photoId: "lpho_1",
      originalFilename: "front.png",
      altText: "Front",
      assetSet: {
        kind: "listing-photo",
        source: {
          mediaType: "image/webp",
          storageKey: expect.stringMatching(/^marketplace\/listings\/lst_1\/lpho_1\/source-/),
        },
      },
    });
    expect(photo.assetSet.variants).toHaveLength(6);
    for (const variant of photo.assetSet.variants) {
      expect(listingPhotoPublicUrl("https://new.test", "lst_1", photo.photoId, variant)).toBe(
        `https://new.test/${variant.storageKey}`,
      );
    }
    expect(listingPhotoPublicUrl("https://new.test", "lst_1", photo.photoId, photo.assetSet.source)).toBeNull();
    expect(stored.every((entry) => entry.contentType === "image/webp")).toBe(true);
    expect(stored.map((entry) => entry.key)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/thumbnail-96w-1x-[a-f0-9]{12}-trim-alpha-v1-[a-f0-9]{12}\.webp$/),
        expect.stringMatching(/catalog-detail-960w-2x-[a-f0-9]{12}-trim-alpha-v1-[a-f0-9]{12}\.webp$/),
      ]),
    );
  });

  it.each([
    ["bytes that are not a picture", new TextEncoder().encode("this is not a picture")],
    ["a picture that trims to nothing", onePixelPng],
  ])("refuses %s as invalid evidence and stores nothing", async (_, body) => {
    const { photo, stored } = normalize(body);

    const error = await photo.then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toMatchObject({ name: "MarketplaceEvidenceGovernanceError", code: "unreadable-image" });
    const answer = listingErrorResponse(error, ["evidence-invalid"]);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: { code: "listing_evidence_invalid" } });
    expect(stored).toEqual([]);
  });

  it("keeps an oversized picture's own refusal", async () => {
    const { photo } = normalize(new Uint8Array([1]), {
      async metadata() {
        return { width: 100_000, height: 100_000 };
      },
      async normalizeDisplaySource() {
        throw new Error("not reached");
      },
      async resizeToWebp() {
        throw new Error("not reached");
      },
    });

    await expect(photo).rejects.toMatchObject({ code: "pixel-budget-exceeded" });
  });

  it.each(["jpeg", "png"] as const)("keeps every pixel of a %s in the stored source", async (format) => {
    const sourceBody = await picture(format);
    const stored = new Map<string, Uint8Array>();
    const photo = await normalizeListingPhoto({
      ...upload,
      sourceBody,
      photoStorage: assetStorage(async (key, body) => void stored.set(key, body)),
    });

    const expected = await sharp(sourceBody)
      .ensureAlpha()
      .trim({ threshold: 8 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { source } = photo.assetSet;
    const actual = await sharp(stored.get(source.storageKey)).ensureAlpha().raw().toBuffer();
    expect(source).toMatchObject({ width: expected.info.width, height: expected.info.height });
    expect(source.width).toBeLessThan(420);
    expect(actual.equals(expected.data)).toBe(true);
  });

  it("stores all sizes at the same time and lists them in their own order", async () => {
    let running = 0;
    let mostRunning = 0;
    let delay = 40;
    const photo = await normalizeListingPhoto({
      ...upload,
      sourceBody: await picture("jpeg"),
      photoStorage: assetStorage(async () => {
        mostRunning = Math.max(mostRunning, ++running);
        // The first write to start is the last to finish.
        await new Promise((resolve) => setTimeout(resolve, (delay -= 5)));
        running -= 1;
      }),
    });

    expect(mostRunning).toBe(7);
    expect(photo.assetSet.source).toMatchObject({ role: "source", density: null });
    expect(photo.assetSet.variants.map(({ role, width, density }) => [role, width, density])).toEqual([
      ["thumbnail", 96, 1],
      ["thumbnail", 192, 2],
      ["search-card", 160, 1],
      ["search-card", 320, 2],
      ["catalog-detail", photo.assetSet.source.width, 1],
      ["catalog-detail", photo.assetSet.source.width, 2],
    ]);
  });

  it("answers a failed write only when no other write is still running", async () => {
    const finished: string[] = [];
    const failure = new Error("Synthetic storage failure");
    const photo = normalizeListingPhoto({
      ...upload,
      sourceBody: await picture("jpeg"),
      photoStorage: assetStorage(async (key) => {
        if (key.includes("/source-")) throw failure;
        await new Promise((resolve) => setTimeout(resolve, 20));
        finished.push(key);
      }),
    });

    await expect(photo).rejects.toBe(failure);
    expect(finished).toHaveLength(6);
  });
});
