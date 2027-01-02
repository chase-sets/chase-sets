import { createHash } from "node:crypto";
import sharp from "sharp";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import type { ReferenceRecordId } from "../../../ids";
import type { CatalogAssetWriter } from "../../source-observations/api/asset-storage";
import {
  BoundedHttpObjectError,
  readBoundedHttpObject,
  type BoundedHttpObjectErrorCode,
} from "../../source-observations/api/providers/bounded-http-object";
import {
  sharpImageProcessor,
  type DecodedPicture,
} from "../../source-observations/api/seeding/product-asset-normalization";
import type { ReferenceArtworkKind, ReferencePicture } from "../domain/domain";

/**
 * Scrydex keeps a logo and a symbol for the sets of these games. Chase Sets has its written approval to copy them
 * and serves only the copies.
 */
const SOURCE_ADDRESSES: Readonly<Record<ReferenceArtworkKind, RegExp>> = {
  logo: sourceAddress("logo"),
  symbol: sourceAddress("symbol"),
};

/**
 * What Scrydex answers, with status 200, for the logo of a set it has none for: the logo of the game. Taken on
 * 2027-01-02 from `/pokemon/`, `/magicthegathering/` and `/lorcana/`. For One Piece it answers 404, as it does for
 * every symbol it does not have.
 */
export const SCRYDEX_PLACEHOLDER_HASHES: ReadonlySet<string> = new Set([
  "a8a45fabc05d364be6407b92b65e22776eaf3f255b492891d34e0de48113df6c",
  "935118105e369a7df9c63c6865c018f0cfbe3cee51717abd1b8015cddb019258",
  "07098d7bb670174f641bb3708ec410e833a646c9c4e3cc7ff48ebfb05fa8717b",
]);

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 16_000_000;
const SOURCE_TIMEOUT_MS = 15_000;
/** Scrydex has the symbols of Magic sets only as drawings. */
const SOURCE_FORMATS: readonly string[] = ["png", "webp", "jpeg", "svg"];
const DRAWING_DENSITY = { usual: 72, max: 2400 };

/** Wide enough for the largest place a page has for one on a screen with two pixels to a point. */
const STORED_WIDTH: Readonly<Record<ReferenceArtworkKind, number>> = { logo: 640, symbol: 256 };
const STORED_QUALITY = 90;
const TRIM_THRESHOLD = 8;
/** A picture smaller than this is a stray dot or an empty file. */
const MIN_SIDE = 8;

/** The source did not answer, so the same request can work later. */
export class ReferenceArtworkSourceUnavailableError extends Error {
  constructor(kind: ReferenceArtworkKind) {
    super(`The address of the ${kind} did not answer. Nothing was changed. Try again later.`);
    this.name = "ReferenceArtworkSourceUnavailableError";
  }
}

export type PreparedReferencePicture = Readonly<{
  kind: ReferenceArtworkKind;
  body: Uint8Array;
  width: number;
  height: number;
  sourceUrl: string;
  sourceHash: string;
}>;

export function assertReferencePictureAddress(kind: ReferenceArtworkKind, url: string): void {
  if (!SOURCE_ADDRESSES[kind].test(url)) {
    throw new CatalogDomainError(
      `The ${kind} must be the address of a set's ${kind} at Scrydex, such as https://images.scrydex.com/pokemon/sv8-${kind}/${kind}.`,
    );
  }
}

/** Downloads a picture and makes the file Catalog keeps of it. Stores nothing. */
export async function prepareReferencePicture(
  input: Readonly<{
    kind: ReferenceArtworkKind;
    url: string;
    fetcher: typeof globalThis.fetch;
    placeholders?: ReadonlySet<string>;
  }>,
): Promise<PreparedReferencePicture> {
  const { kind, url, placeholders = SCRYDEX_PLACEHOLDER_HASHES } = input;
  assertReferencePictureAddress(kind, url);
  const { body: source, contentType } = await download(input);
  if (!contentType.toLowerCase().startsWith("image/")) throw notAPicture(kind);
  const sourceHash = hash(source);
  if (placeholders.has(sourceHash)) {
    throw new CatalogDomainError(
      `Scrydex has no ${kind} for this set. It answered with the logo of the game, which was not used.`,
    );
  }
  const stored = await normalize(kind, source);
  return { kind, ...stored, sourceUrl: url, sourceHash };
}

/** The name covers the stored bytes too, so a picture made in another way later gets another address. */
export async function storeReferencePicture(
  storage: CatalogAssetWriter,
  referenceRecordId: ReferenceRecordId,
  { kind, body, width, height, sourceUrl, sourceHash }: PreparedReferencePicture,
): Promise<ReferencePicture> {
  const { publicUrl } = await storage.putObject({
    key: `catalog/reference-artwork/${referenceRecordId}/${kind}-${sourceHash.slice(0, 12)}-${hash(body).slice(0, 12)}.webp`,
    body,
    contentType: "image/webp",
    cacheControl: "public, max-age=31536000, immutable",
  });
  return { url: publicUrl, width, height, sourceUrl, sourceHash };
}

async function download({
  kind,
  url,
  fetcher,
}: Readonly<{ kind: ReferenceArtworkKind; url: string; fetcher: typeof globalThis.fetch }>) {
  try {
    return await readBoundedHttpObject({
      // No redirect is followed either way. Asked like this, its status comes back, so that it can be told from
      // an address that does not answer.
      fetch: (address, init) => fetcher(address, { ...init, redirect: "manual" }),
      url,
      maxBytes: MAX_SOURCE_BYTES,
      deadlineMs: SOURCE_TIMEOUT_MS,
      accept: "image/*",
    });
  } catch (error) {
    if (!(error instanceof BoundedHttpObjectError)) throw error;
    const refusal = refusalOf(kind, error.code, error.httpStatus);
    throw refusal ? new CatalogDomainError(refusal) : new ReferenceArtworkSourceUnavailableError(kind);
  }
}

/** Null for a failure that can pass. */
function refusalOf(
  kind: ReferenceArtworkKind,
  code: BoundedHttpObjectErrorCode,
  httpStatus: number | null,
): string | null {
  if (code === "not-found") return `Scrydex has no ${kind} for this set.`;
  if (code === "response-too-large") return `The file of the ${kind} is larger than 2 MB.`;
  if (httpStatus !== null && httpStatus >= 300 && httpStatus < 400) {
    return `The address of the ${kind} leads to another address, which Catalog does not follow.`;
  }
  return null;
}

async function normalize(
  kind: ReferenceArtworkKind,
  source: Uint8Array,
): Promise<Readonly<{ body: Uint8Array; width: number; height: number }>> {
  try {
    const picture = await trimmed(await readable(kind, source));
    const { channels, pixels } = picture;
    const shows = pixels.some((value, index) => index % channels === channels - 1 && value > 0);
    if (shows && Math.max(picture.width, picture.height) >= MIN_SIDE) {
      return await sharpImageProcessor.resizeToWebp({ picture, width: STORED_WIDTH[kind], quality: STORED_QUALITY });
    }
  } catch {
    // The decoder names what is wrong with the file, which says nothing to an operator.
  }
  throw notAPicture(kind);
}

/** Only see-through edges are empty. A frame of one color is part of a logo, unlike the ground of a product's photo. */
async function trimmed(raster: Uint8Array): Promise<DecodedPicture> {
  const decoded = await sharp(raster).toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = decoded.info;
  const { data, info } = await sharp(decoded.data, { raw: { width, height, channels } })
    .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: TRIM_THRESHOLD })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { pixels: data, width: info.width, height: info.height, channels: info.channels };
}

/** The file itself, or a drawing at the size it is stored in, once its format and size are known to be fine. */
async function readable(kind: ReferenceArtworkKind, source: Uint8Array): Promise<Uint8Array> {
  const limits = { limitInputPixels: MAX_SOURCE_PIXELS };
  const { format, width, height } = await sharp(source, limits).metadata();
  if (!format || !SOURCE_FORMATS.includes(format) || width * height > MAX_SOURCE_PIXELS) throw notAPicture(kind);
  if (format !== "svg") return source;
  const enlarged = (DRAWING_DENSITY.usual * STORED_WIDTH[kind]) / Math.max(width, height);
  const density = Math.min(DRAWING_DENSITY.max, Math.max(1, enlarged));
  return new Uint8Array(
    await sharp(source, { ...limits, density })
      .png()
      .toBuffer(),
  );
}

function notAPicture(kind: ReferenceArtworkKind): CatalogDomainError {
  return new CatalogDomainError(`The address of the ${kind} did not answer with a picture Catalog can read.`);
}

function sourceAddress(kind: ReferenceArtworkKind): RegExp {
  return new RegExp(
    `^https://images\\.scrydex\\.com/(?:pokemon|magicthegathering|onepiece|lorcana)/[A-Za-z0-9][A-Za-z0-9._-]*-${kind}/${kind}$`,
  );
}

function hash(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}
