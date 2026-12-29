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
function pictureRaster(format: "jpeg" | "png") {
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
  return { pixels, width, height };
}

async function picture(format: "jpeg" | "png") {
  const { pixels, width, height } = pictureRaster(format);
  const image = sharp(pixels, { raw: { width, height, channels: 4 } });
  return new Uint8Array(await (format === "jpeg" ? image.jpeg({ quality: 90 }) : image.png()).toBuffer());
}

type Place = (row: number, column: number, width: number, height: number) => readonly [x: number, y: number];

/** For each EXIF orientation, where in the upright picture a pixel of the camera's own rows and columns belongs. */
const exifPlaces: readonly (readonly [orientation: number, sideways: boolean, place: Place])[] = [
  [1, false, (row, column) => [column, row]],
  [2, false, (row, column, width) => [width - 1 - column, row]],
  [3, false, (row, column, width, height) => [width - 1 - column, height - 1 - row]],
  [4, false, (row, column, _width, height) => [column, height - 1 - row]],
  [5, true, (row, column) => [row, column]],
  [6, true, (row, column, width) => [width - 1 - row, column]],
  [7, true, (row, column, width, height) => [width - 1 - row, height - 1 - column]],
  [8, true, (row, column, _width, height) => [row, height - 1 - column]],
];

/** The upright picture as a camera held another way records it: turned pixels and a tag that says how. */
async function taggedPicture(orientation: number, sideways: boolean, place: Place) {
  const { pixels, width, height } = pictureRaster("png");
  const [columns, rows] = sideways ? [height, width] : [width, height];
  const recorded = Buffer.alloc(pixels.length);
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const [x, y] = place(row, column, width, height);
      pixels.copy(recorded, (row * columns + column) * 4, (y * width + x) * 4, (y * width + x + 1) * 4);
    }
  }
  const body = await sharp(recorded, { raw: { width: columns, height: rows, channels: 4 } })
    .withMetadata({ orientation })
    .png()
    .toBuffer();
  expect(await sharp(body).metadata()).toMatchObject({ width: columns, height: rows, orientation });
  return new Uint8Array(body);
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
        expect.stringMatching(/thumbnail-96w-1x-[a-f0-9]{12}-trim-alpha-v3-[a-f0-9]{12}\.webp$/),
        expect.stringMatching(/catalog-detail-960w-2x-[a-f0-9]{12}-trim-alpha-v3-[a-f0-9]{12}\.webp$/),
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

  it.each(["jpeg", "png"] as const)("stores a %s at its own size and close to the original", async (format) => {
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
    expect(actual.byteLength).toBe(expected.data.byteLength);
    let difference = 0;
    let otherAlpha = 0;
    for (let index = 0; index < actual.byteLength; index++) {
      if (index % 4 === 3) otherAlpha += Number(actual[index] !== expected.data[index]);
      else difference += Math.abs(actual[index]! - expected.data[index]!);
    }
    expect(difference / (actual.byteLength * 0.75)).toBeLessThan(2.5);
    expect(otherAlpha).toBe(0);
  });

  it("stores a full-size iPhone photo with its longest side at 4032 pixels", async () => {
    const body = await sharp({ create: { width: 5712, height: 4284, channels: 3, background: "white" } })
      .composite([
        { input: { create: { width: 5664, height: 4236, channels: 3, background: "navy" } }, left: 24, top: 24 },
      ])
      .png()
      .toBuffer();
    const { photo, stored } = normalize(new Uint8Array(body));

    expect((await photo).assetSet.source).toMatchObject({ width: 4032, height: 3015 });
    expect(stored).toHaveLength(7);
  });

  it.each(exifPlaces)(
    "stores a photo with EXIF orientation %i upright in every size, without the tag",
    async (...exif) => {
      const store = async (sourceBody: Uint8Array) => {
        const stored = new Map<string, Uint8Array>();
        const { assetSet } = await normalizeListingPhoto({
          ...upload,
          sourceBody,
          photoStorage: assetStorage(async (key, body) => void stored.set(key, body)),
        });
        return [assetSet.source, ...assetSet.variants].map(({ width, height, storageKey }) => ({
          width,
          height,
          body: Buffer.from(stored.get(storageKey)!),
        }));
      };
      const upright = await store(await picture("png"));
      const tagged = await store(await taggedPicture(...exif));

      expect(tagged[0]).toMatchObject({ width: 380, height: 520 });
      expect(tagged.map(({ width, height }) => [width, height])).toEqual(
        upright.map(({ width, height }) => [width, height]),
      );
      for (const [index, { width, height, body }] of tagged.entries()) {
        expect(body.equals(upright[index]!.body)).toBe(true);
        const metadata = await sharp(body).metadata();
        expect(metadata).toMatchObject({ width, height });
        expect(metadata.orientation).toBeUndefined();
        expect(metadata.exif).toBeUndefined();
      }
    },
  );

  it("refuses a tagged photo with too many pixels and stores nothing", async () => {
    const body = await sharp({ create: { width: 6251, height: 4000, channels: 3, background: "white" } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const { photo, stored } = normalize(new Uint8Array(body));

    await expect(photo).rejects.toMatchObject({ code: "unreadable-image" });
    expect(stored).toEqual([]);
  });

  it("stores only the photo from a JPEG that also holds a gain map", async () => {
    const photo = Buffer.from(await picture("jpeg"));
    const gainMap = await sharp({ create: { width: 105, height: 140, channels: 3, background: "gray" } })
      .jpeg()
      .toBuffer();
    // An APP2 index of two pictures (CIPA DC-007), as phones write it: the photo, then its gain map behind it.
    const index = Buffer.alloc(90);
    index.writeUInt32BE(0xffe20058, 0);
    index.write("MPF\0MM\0*", 4, "latin1");
    index.writeUInt32BE(8, 12);
    index.writeUInt16BE(3, 16);
    index.writeUInt32BE(photo.byteLength + index.byteLength, 62);
    index.writeUInt32BE(gainMap.byteLength, 78);
    index.writeUInt32BE(photo.byteLength + index.byteLength - 10, 82);
    for (const [entry, [tag, type, count, value]] of (
      [
        [0xb000, 7, 4, 0x30313030],
        [0xb001, 4, 1, 2],
        [0xb002, 7, 32, 50],
      ] as const
    ).entries()) {
      index.writeUInt16BE(tag, 18 + 12 * entry);
      index.writeUInt16BE(type, 20 + 12 * entry);
      index.writeUInt32BE(count, 22 + 12 * entry);
      index.writeUInt32BE(value, 26 + 12 * entry);
    }
    index.writeUInt32BE(0x030000, 58);
    const store = async (sourceBody: Uint8Array) => {
      const stored = new Map<string, Uint8Array>();
      const { assetSet } = await normalizeListingPhoto({
        ...upload,
        sourceBody,
        photoStorage: assetStorage(async (key, body) => void stored.set(key, body)),
      });
      return Buffer.from(stored.get(assetSet.source.storageKey)!);
    };

    const both = Buffer.concat([photo.subarray(0, 2), index, photo.subarray(2), gainMap]);
    expect((await store(new Uint8Array(both))).equals(await store(new Uint8Array(photo)))).toBe(true);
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

  it.each(["removes", "cannot remove"])("answers the failed write when storage %s the other files", async (outcome) => {
    const stored: string[] = [];
    const deleted: string[] = [];
    const failure = new Error("Synthetic storage failure");
    const photo = normalizeListingPhoto({
      ...upload,
      sourceBody: await picture("jpeg"),
      photoStorage: {
        ...assetStorage(async (key) => {
          if (key.includes("/thumbnail-96w")) throw failure;
          stored.push(key);
        }),
        deleteObjects: async (keys) => {
          if (outcome === "cannot remove") throw new Error("Synthetic deletion failure");
          deleted.push(...keys);
        },
      },
    });

    await expect(photo).rejects.toBe(failure);
    expect(stored).toHaveLength(6);
    expect(deleted.sort()).toEqual(outcome === "removes" ? stored.sort() : []);
  });
});
