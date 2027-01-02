import {
  currentProviderSendAdmission,
  currentProviderSendBinding,
  ProviderSendStoppedError,
} from "../providers/provider-send-admission";
import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  PRODUCT_ASSET_VARIANT_SPECS,
  type ProductAssetSet,
  type ProductAssetVariant,
} from "../../../../support/runtime-support/product-assets";
import type { CatalogAssetStorage, CatalogAssetWriter } from "./asset-storage";
import type { SourceObservationNormalized } from "../../domain/domain";
import { readBoundedHttpObject } from "../providers/bounded-http-object";
import { fetchKnownPicture, isKnownPictureUrl, PictureHostRefusedError } from "../providers/picture-hosts";

const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * How round a real card's corners are, as a share of its width in millimeters. Pokemon, One Piece,
 * Magic and Lorcana are measured on provider pictures that come with their corners cut. Yu-Gi-Oh!
 * has none, so its much smaller corner is estimated from scans of real cards, at 1 to 2 mm.
 */
const CARD_CORNER_RADII = {
  "pokemon-card": 3.1 / 63,
  "one-piece-card-print": 3.1 / 63,
  "magic-card-print": 2.7 / 63,
  "lorcana-card-print": 2.7 / 63,
  "yugioh-card-print": 1.5 / 59,
} satisfies Partial<Record<SourceObservationNormalized["kind"], number>>;

/** What a picture shows: one card, whose outline is known, or anything else, which keeps the outline it came with. */
export type ProductAssetShape = keyof typeof CARD_CORNER_RADII | "as-pictured";

const TRIM_VERSION = "trim-alpha-v1";
const CARD_SHAPE_VERSION = "card-shape-v1";
/** Short side over long side. Cards are 63 x 88 mm or 59 x 86 mm, and scans differ a little. */
const CARD_PROPORTIONS = { min: 0.66, max: 0.77 };
const TRIM_THRESHOLD = 8;
/**
 * How long the encoder looks for smaller files. Its default, 4, costs about twice the CPU for files 3% smaller.
 * File names cover the pixels but not this, so changing it alone would write other bytes under the same names.
 */
const VARIANT_ENCODER_EFFORT = 2;

const LORCANA_APPROVED_IMAGE_PROVIDER_PRECEDENCE = ["lorcanajson", "scrydex", "lorcast", "tcgplayer"] as const;
const PROMOTION_IMAGE_PROVIDERS = {
  magic: ["scryfall"],
  onePiece: ["scrydex"],
  yugiohCardPrint: ["ygoprodeck"],
  yugiohSealedProduct: ["ygojson", "scrydex"],
};

export const CATALOG_PRODUCT_IMAGE_RETENTION_POLICY = {
  policyKey: "catalog-product-image-retention-v1",
  retentionKind: "retain-while-referenced",
  previewRetentionDays: 90,
  takedownPath: "catalog-asset-takedown",
  removalSlaDays: 30,
} as const;

export type OnePieceImageEvidenceProviderKey = "scrydex" | "tcgplayer" | "bandai-official" | "comparison-only";

export type LorcanaImageEvidenceProviderKey =
  | "lorcanajson"
  | "lorcast"
  | "scrydex"
  | "tcgplayer"
  | "ravensburger-lorcana-official"
  | "disney-lorcana-official"
  | "comparison-only";

export type OnePieceImageEvidenceResult = Readonly<{
  status: "current" | "missing" | "unapproved";
  imageUrls: readonly string[];
  diagnostics: readonly string[];
  retentionPolicy: typeof CATALOG_PRODUCT_IMAGE_RETENTION_POLICY;
}>;

export type LorcanaImageEvidenceCandidate = Readonly<{
  providerKey: LorcanaImageEvidenceProviderKey | string;
  imageUrls: readonly string[] | null | undefined;
}>;

export type LorcanaImageEvidenceResult = Readonly<{
  status: "current" | "missing" | "unapproved";
  providerKey: string;
  imageUrls: readonly string[];
  diagnostics: readonly string[];
  retentionPolicy: typeof CATALOG_PRODUCT_IMAGE_RETENTION_POLICY;
}>;

/** A picture decoded once, so that no size has to decode it again. */
export type DecodedPicture = Readonly<{
  pixels: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
}>;

export type CatalogImageProcessor = Readonly<{
  metadata(body: Uint8Array): Promise<{ width: number; height: number }>;
  normalizeDisplaySource(body: Uint8Array, shape: ProductAssetShape): Promise<DecodedPicture>;
  resizeToWebp(input: {
    picture: DecodedPicture;
    width: number;
    quality: number;
  }): Promise<{ body: Uint8Array; width: number; height: number }>;
}>;

export type NormalizeProductAssetInput = Readonly<{
  sourceBody: Uint8Array;
  shape: ProductAssetShape;
  sourceContentType: string;
  sourceProviderKey?: string;
  sourceUrl?: string | null;
  storageBaseKey: string;
  generatedAt: string;
  assetStorage: CatalogAssetWriter;
  imageProcessor?: CatalogImageProcessor;
  preparedSource?: PreparedProductAssetSource;
}>;

export type PreparedProductAssetSource = Readonly<{
  shape: ProductAssetShape;
  sourceHash: string;
  displayHash: string;
  width: number;
  height: number;
  variants: readonly Readonly<{
    body: Uint8Array;
    width: number;
    height: number;
  }>[];
}>;

export type NormalizeLorcanaImageAssetInput = Readonly<{
  shape: ProductAssetShape;
  providerKey: LorcanaImageEvidenceProviderKey | string;
  imageUrls: readonly string[] | null | undefined;
  observedAt: string;
  storageBaseKey: string;
  fetcher: typeof globalThis.fetch;
  assetStorage: CatalogAssetWriter;
  findExisting: FindExistingPicture;
  imageProcessor?: CatalogImageProcessor;
}>;

/** The picture an Item has, or that its unfinished plan names, whose source has this hash. */
export type FindExistingPicture = (sourceHash: string) => ProductAssetSet | null | Promise<ProductAssetSet | null>;

/**
 * Fully decodes a retained source image without writing any derived assets.
 * Observation Pack replay calls this for every declared asset before the first
 * aggregate write so truncated or otherwise undecodable images fail closed.
 */
export async function assertDecodableProductAssetSource(body: Uint8Array): Promise<void> {
  if (body.byteLength === 0) {
    throw new Error("Product asset source image is empty.");
  }

  const { info } = await sharp(body).raw().toBuffer({ resolveWithObject: true });
  if (!info.width || !info.height || info.channels < 1) {
    throw new Error("Product asset source image must decode to readable pixels.");
  }
}

export function productAssetShape(kind: SourceObservationNormalized["kind"]): ProductAssetShape {
  return kind in CARD_CORNER_RADII ? (kind as ProductAssetShape) : "as-pictured";
}

export async function prepareProductAssetSource(
  sourceBody: Uint8Array,
  shape: ProductAssetShape,
  imageProcessor: CatalogImageProcessor = sharpImageProcessor,
): Promise<PreparedProductAssetSource> {
  const sourceHash = hashBytes(sourceBody);
  const picture = await imageProcessor.normalizeDisplaySource(sourceBody, shape);
  const displayHash = hashPicture(picture);
  const metadata = await imageProcessor.metadata(sourceBody);
  const variants: PreparedProductAssetSource["variants"][number][] = [];
  for (const spec of PRODUCT_ASSET_VARIANT_SPECS) {
    variants.push(await imageProcessor.resizeToWebp({ picture, width: spec.width, quality: spec.quality }));
  }
  return { shape, sourceHash, displayHash, ...metadata, variants };
}

export async function normalizeProductAssetSet(input: NormalizeProductAssetInput): Promise<ProductAssetSet> {
  const imageProcessor = input.imageProcessor ?? sharpImageProcessor;
  const sourceHash = hashBytes(input.sourceBody);
  const prepared =
    input.preparedSource ?? (await prepareProductAssetSource(input.sourceBody, input.shape, imageProcessor));
  if (
    prepared.sourceHash !== sourceHash ||
    prepared.shape !== input.shape ||
    prepared.variants.length !== PRODUCT_ASSET_VARIANT_SPECS.length
  ) {
    throw new Error("Prepared product asset source does not match the source image.");
  }
  // One upload mostly waits for the store, so the source and its sizes go together.
  const [source, variants] = await Promise.all([
    storeVariant({
      assetStorage: input.assetStorage,
      storageKey: `${input.storageBaseKey}/source-${sourceHash.slice(0, 12)}.webp`,
      body: input.sourceBody,
      width: prepared.width,
      height: prepared.height,
      role: "source",
      density: null,
      generatedAt: input.generatedAt,
    }),
    storeDisplayVariants(prepared, input),
  ]);

  return {
    kind: "product-image",
    sourceHash,
    sourcePolicy: {
      sourceProviderKey: normalizeProviderKey(input.sourceProviderKey ?? "unknown"),
      sourceUrlHost: sourceUrlHost(input.sourceUrl ?? null),
      sourceUrlHash: input.sourceUrl ? hashString(input.sourceUrl) : null,
      sourceContentType: input.sourceContentType,
      approval: "catalog-owned-rehost-approved",
      rehostingBehavior: "store-source-and-webp-display-variants",
      retention: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
    },
    source,
    variants,
  };
}

async function storeDisplayVariants(
  prepared: PreparedProductAssetSource,
  input: Pick<NormalizeProductAssetInput, "assetStorage" | "storageBaseKey" | "generatedAt">,
): Promise<ProductAssetVariant[]> {
  const { shape, sourceHash, displayHash } = prepared;
  return Promise.all(
    PRODUCT_ASSET_VARIANT_SPECS.map((spec, index) => {
      const resized = prepared.variants[index];
      return storeVariant({
        assetStorage: input.assetStorage,
        storageKey: `${input.storageBaseKey}/${spec.role}-${spec.width}w-${spec.density}x-${sourceHash.slice(0, 12)}-${shape === "as-pictured" ? TRIM_VERSION : CARD_SHAPE_VERSION}-${displayHash.slice(0, 12)}.webp`,
        body: resized.body,
        width: resized.width,
        height: resized.height,
        role: spec.role,
        density: spec.density,
        generatedAt: input.generatedAt,
      });
    }),
  );
}

/** True for a card's picture whose sizes Catalog made before it cut a card's corners. */
export function predatesCardShape({ sourceHash, variants }: ProductAssetSet): boolean {
  const madeBefore = `-${sourceHash.slice(0, 12)}-${TRIM_VERSION}-`;
  return variants.length > 0 && variants.every(({ storageKey }) => storageKey.includes(madeBefore));
}

/** Makes a picture's sizes again from its own stored source, which stays as it is with its provenance. */
export async function remakeProductAssetVariants(input: {
  current: ProductAssetSet;
  shape: ProductAssetShape;
  generatedAt: string;
  assetStorage: CatalogAssetStorage;
}): Promise<ProductAssetSet> {
  const { storageKey } = input.current.source;
  const stored = await input.assetStorage.getObject(storageKey);
  if (!stored) throw new Error("Product asset source image is not in storage.");
  const prepared = await prepareProductAssetSource(stored.body, input.shape);
  if (prepared.sourceHash !== input.current.sourceHash) {
    throw new Error("Stored product asset source does not match its source hash.");
  }
  const variants = await storeDisplayVariants(prepared, {
    assetStorage: input.assetStorage,
    storageBaseKey: storageKey.slice(0, storageKey.lastIndexOf("/")),
    generatedAt: input.generatedAt,
  });
  return { ...input.current, variants };
}

export function extractApprovedLorcanaImageEvidence(input: LorcanaImageEvidenceCandidate): LorcanaImageEvidenceResult {
  const providerKey = normalizeProviderKey(input.providerKey);
  const approvedProvider = LORCANA_APPROVED_IMAGE_PROVIDER_PRECEDENCE.includes(
    providerKey as (typeof LORCANA_APPROVED_IMAGE_PROVIDER_PRECEDENCE)[number],
  );
  if (!approvedProvider) {
    return {
      status: "unapproved",
      providerKey,
      imageUrls: [],
      diagnostics: [`Provider '${providerKey}' is not approved for retained Lorcana image evidence.`],
      retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
    };
  }

  const namedUrls = httpsImageUrls(input.imageUrls);
  const imageUrls = namedUrls.filter((url) => isKnownPictureUrl(providerKey, url));
  if (imageUrls.length === 0) {
    return {
      status: namedUrls.length === 0 ? "missing" : "unapproved",
      providerKey,
      imageUrls: [],
      diagnostics: [
        namedUrls.length === 0
          ? `${providerKey} did not provide approved Lorcana image URI evidence.`
          : `${providerKey} provided no Lorcana image URI on a known picture host.`,
      ],
      retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
    };
  }

  return {
    status: "current",
    providerKey,
    imageUrls,
    diagnostics: [],
    retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
  };
}

export function selectApprovedLorcanaImageEvidence(
  candidates: readonly LorcanaImageEvidenceCandidate[],
): LorcanaImageEvidenceResult {
  const evaluated = candidates.map(extractApprovedLorcanaImageEvidence);
  const currentByPrecedence = LORCANA_APPROVED_IMAGE_PROVIDER_PRECEDENCE.map((providerKey) =>
    evaluated.find((candidate) => candidate.providerKey === providerKey && candidate.status === "current"),
  ).find((candidate): candidate is LorcanaImageEvidenceResult => Boolean(candidate));
  if (currentByPrecedence) {
    return currentByPrecedence;
  }

  return {
    status: "missing",
    providerKey: "none",
    imageUrls: [],
    diagnostics: evaluated.flatMap((candidate) => candidate.diagnostics),
    retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
  };
}

/** For the whole picture: its redirects and its body too. */
const LORCANA_PICTURE_TIMEOUT_MS = 15_000;

export async function normalizeLorcanaImageAsset(
  input: NormalizeLorcanaImageAssetInput,
): Promise<ProductAssetSet | null> {
  const evidence = extractApprovedLorcanaImageEvidence(input);
  const [sourceUrl] = evidence.imageUrls;
  // An armed window stops on a bad address even though it would not be asked.
  const [namedUrl] = httpsImageUrls(input.imageUrls);

  if (namedUrl && currentProviderSendAdmission()?.enabled && currentProviderSendBinding()) {
    const destination = new URL(sourceUrl ?? namedUrl);
    // Evidence approves retention, not API access or credential-bearing image URLs.
    if (
      destination.protocol !== "https:" ||
      destination.username ||
      destination.password ||
      destination.search ||
      destination.hash ||
      destination.hostname.split(".").includes("api") ||
      /\/(?:api|v\d+)(?:\/|$)/i.test(destination.pathname) ||
      !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(destination.pathname)
    )
      throw new ProviderSendStoppedError("unknown-request");
  }
  if (!sourceUrl) {
    return null;
  }

  const signal = AbortSignal.timeout(LORCANA_PICTURE_TIMEOUT_MS);
  const response = await fetchKnownPicture({
    provider: "catalog-mirror",
    providerKey: evidence.providerKey,
    url: sourceUrl,
    fetcher: (address, init) => input.fetcher(address, { ...init, signal }),
  });
  if (!response.ok) {
    throw new Error(`Lorcana image asset request failed with ${response.status} for ${sourceUrl}.`);
  }

  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!contentType.startsWith("image/")) {
    throw new Error(`Lorcana image asset response must be an image for ${sourceUrl}.`);
  }

  const { existing, sourceBody } = await encodeUnknownPicture(
    new Uint8Array(await response.arrayBuffer()),
    input.findExisting,
  );
  return (
    existing ??
    normalizeProductAssetSet({
      sourceBody,
      shape: input.shape,
      sourceContentType: "image/webp",
      sourceProviderKey: evidence.providerKey,
      sourceUrl,
      storageBaseKey: input.storageBaseKey,
      generatedAt: input.observedAt,
      assetStorage: input.assetStorage,
      imageProcessor: input.imageProcessor,
    })
  );
}

/** Catalog stores every source picture as WebP. */
export async function encodeWebp(received: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await sharp(received).webp({ quality: 100 }).toBuffer());
}

/**
 * Encodes a picture as it is stored, unless it is known already. A later release stores the file as it was
 * received, so a known source has either hash. Without the first one, going back to this release would take
 * those pictures for new ones.
 */
async function encodeUnknownPicture(
  received: Uint8Array,
  findExisting: FindExistingPicture,
): Promise<Readonly<{ existing: ProductAssetSet; sourceBody?: never } | { existing: null; sourceBody: Uint8Array }>> {
  const asReceived = await findExisting(hashBytes(received));
  if (asReceived) return { existing: asReceived };
  const sourceBody = await encodeWebp(received);
  const encoded = await findExisting(hashBytes(sourceBody));
  return encoded ? { existing: encoded } : { existing: null, sourceBody };
}

export function extractApprovedOnePieceImageEvidence(input: {
  providerKey: OnePieceImageEvidenceProviderKey | string;
  imageUrls: readonly string[] | null | undefined;
}): OnePieceImageEvidenceResult {
  const providerKey = normalizeProviderKey(input.providerKey);
  // Retaining a source URI does not authorize fetching it during promotion.
  const approvedProvider = providerKey === "scrydex" || providerKey === "tcgplayer";
  if (!approvedProvider) {
    return {
      status: "unapproved",
      imageUrls: [],
      diagnostics: [`Provider '${providerKey}' is not approved for retained One Piece image evidence.`],
      retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
    };
  }

  const imageUrls = httpsImageUrls(input.imageUrls);
  if (imageUrls.length === 0) {
    return {
      status: "missing",
      imageUrls: [],
      diagnostics: [`${providerKey} did not provide approved One Piece image URI evidence.`],
      retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
    };
  }

  return {
    status: "current",
    imageUrls,
    diagnostics: [],
    retentionPolicy: CATALOG_PRODUCT_IMAGE_RETENTION_POLICY,
  };
}

type PromotionImageEvidenceInput = Readonly<{
  normalized: SourceObservationNormalized;
  providerKey: string;
}>;

export function canSupplyCatalogOwnedPromotionImage(providerKey: string): boolean {
  const key = normalizeProviderKey(providerKey);
  return Object.values(PROMOTION_IMAGE_PROVIDERS).some((providers) => providers.includes(key));
}

export function isCatalogOwnedPromotionImageKind(kind: SourceObservationNormalized["kind"]): boolean {
  return (
    kind === "magic-card-print" ||
    kind === "one-piece-card-print" ||
    kind === "one-piece-sealed-product" ||
    kind === "yugioh-card-print" ||
    kind === "yugioh-sealed-product"
  );
}

export function approvedPromotionImageUrls(input: PromotionImageEvidenceInput): readonly string[] {
  const { normalized } = input;
  const providerKey = normalizeProviderKey(input.providerKey);
  switch (normalized.kind) {
    case "magic-card-print":
      return PROMOTION_IMAGE_PROVIDERS.magic.includes(providerKey)
        ? safeImageUrls(providerKey, normalized.imageUrls)
        : [];
    case "one-piece-card-print":
    case "one-piece-sealed-product": {
      if (!PROMOTION_IMAGE_PROVIDERS.onePiece.includes(providerKey)) return [];
      const evidence = extractApprovedOnePieceImageEvidence({ providerKey, imageUrls: normalized.imageUrls });
      return evidence.status === "current" ? safeImageUrls(providerKey, evidence.imageUrls) : [];
    }
    case "yugioh-card-print":
      return PROMOTION_IMAGE_PROVIDERS.yugiohCardPrint.includes(providerKey)
        ? safeImageUrls(providerKey, normalized.imageUrls)
        : [];
    case "yugioh-sealed-product":
      return PROMOTION_IMAGE_PROVIDERS.yugiohSealedProduct.includes(providerKey)
        ? safeImageUrls(providerKey, normalized.imageUrls)
        : [];
    default:
      return [];
  }
}

/** True when a record names a picture and none it names is on a known host. */
export function namesOnlyUnknownPictures({ normalized, providerKey }: PromotionImageEvidenceInput): boolean {
  const named = "imageUrls" in normalized ? normalized.imageUrls.map((url) => url.trim()).filter(Boolean) : [];
  return named.length > 0 && !named.some((url) => isKnownPictureUrl(normalizeProviderKey(providerKey), url));
}

function safeImageUrls(providerKey: string, urls: readonly string[]): string[] {
  return [...new Set(urls.map((url) => url.trim()).filter((url) => isKnownPictureUrl(providerKey, url)))];
}

export async function normalizePromotionImageAsset(input: {
  shape: ProductAssetShape;
  providerKey: string;
  sourceUrl: string;
  observedAt: string;
  storageBaseKey: string;
  fetcher: typeof globalThis.fetch;
  assetStorage: CatalogAssetWriter;
  findExisting: FindExistingPicture;
}): Promise<ProductAssetSet> {
  const pictureProviderKey = normalizeProviderKey(input.providerKey);
  if (!isKnownPictureUrl(pictureProviderKey, input.sourceUrl)) throw new PictureHostRefusedError();
  const response = await readBoundedHttpObject({
    fetch: input.fetcher,
    url: input.sourceUrl,
    maxBytes: 10 * 1024 * 1024,
    deadlineMs: 15_000,
    accept: "image/*",
    pictureProviderKey,
  });
  if (!response.contentType.toLowerCase().startsWith("image/")) {
    throw new Error("Catalog promotion image response must be an image.");
  }
  const { existing, sourceBody } = await encodeUnknownPicture(response.body, input.findExisting);
  return (
    existing ??
    normalizeProductAssetSet({
      sourceBody,
      shape: input.shape,
      sourceContentType: "image/webp",
      sourceProviderKey: input.providerKey,
      sourceUrl: input.sourceUrl,
      storageBaseKey: input.storageBaseKey,
      generatedAt: input.observedAt,
      assetStorage: input.assetStorage,
    })
  );
}

async function storeVariant(input: {
  assetStorage: CatalogAssetWriter;
  storageKey: string;
  body: Uint8Array;
  width: number;
  height: number;
  role: ProductAssetVariant["role"];
  density: ProductAssetVariant["density"];
  generatedAt: string;
}): Promise<ProductAssetVariant> {
  const stored = await input.assetStorage.putObject({
    key: input.storageKey,
    body: input.body,
    contentType: "image/webp",
    cacheControl: ASSET_CACHE_CONTROL,
  });

  return {
    role: input.role,
    width: input.width,
    height: input.height,
    density: input.density,
    mediaType: "image/webp",
    storageKey: stored.key,
    publicUrl: stored.publicUrl,
    byteSize: input.body.byteLength,
    generatedAt: input.generatedAt,
  };
}

export const sharpImageProcessor: CatalogImageProcessor = {
  async metadata(body) {
    const metadata = await sharp(body).metadata();
    if (!metadata.width || !metadata.height) {
      throw new Error("Product asset source image must have readable dimensions.");
    }

    return {
      width: metadata.width,
      height: metadata.height,
    };
  },
  async normalizeDisplaySource(body, shape) {
    const card = shape === "as-pictured" ? null : await cardPicture(body, CARD_CORNER_RADII[shape]);
    if (card) return card;
    const { data, info } = await sharp(body)
      .ensureAlpha()
      .trim({ threshold: TRIM_THRESHOLD })
      .raw()
      .toBuffer({ resolveWithObject: true });

    return { pixels: data, width: info.width, height: info.height, channels: info.channels };
  },
  async resizeToWebp({ picture, width, quality }) {
    const { pixels, ...raw } = picture;
    const { data, info } = await sharp(pixels, { raw })
      .resize({
        width,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality, effort: VARIANT_ENCODER_EFFORT })
      .toBuffer({ resolveWithObject: true });

    return {
      body: new Uint8Array(data),
      width: info.width,
      height: info.height,
    };
  },
};

/**
 * The card with its corners cut, or null for a picture that is not the shape of a card.
 *
 * A border is part of the card, so only transparent padding is trimmed. Padding of a plain color is
 * trimmed too when the picture is not card-shaped with it, such as a card on a square white ground.
 */
async function cardPicture(body: Uint8Array, cornerRadius: number): Promise<DecodedPicture | null> {
  const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
  // Decoded first: sharp trims before it adds an alpha channel, and would take a black border for transparency.
  const decoded = await sharp(body).toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: sourceWidth, height: sourceHeight, channels: sourceChannels } = decoded.info;
  const raw = { width: sourceWidth, height: sourceHeight, channels: sourceChannels };
  const padding = fillsItsFrame(decoded.data, raw) ? null : { background: transparent, threshold: TRIM_THRESHOLD };
  for (const trim of [padding, { threshold: TRIM_THRESHOLD }]) {
    const { data, info } = trim
      ? await sharp(decoded.data, { raw }).trim(trim).raw().toBuffer({ resolveWithObject: true })
      : decoded;
    const { width, height, channels } = info;
    const proportions = Math.min(width, height) / Math.max(width, height);
    if (proportions < CARD_PROPORTIONS.min || proportions > CARD_PROPORTIONS.max) continue;
    cutCorners(data, width, height, channels, cornerRadius * Math.min(width, height));
    return { pixels: data, width, height, channels };
  }
  return null;
}

/**
 * Whether the middle of each edge is opaque, so that trimming transparent padding would cut nothing. The trim is
 * the dearest step of a picture. It looks at the median of 3 x 3 pixels, so a block of that size has to be opaque.
 */
export function fillsItsFrame(
  pixels: Uint8Array,
  { width, height, channels }: Readonly<{ width: number; height: number; channels: number }>,
): boolean {
  if (width < 3 || height < 3) return false;
  const middleX = Math.floor((width - 3) / 2);
  const middleY = Math.floor((height - 3) / 2);
  const opaque = ([left, top]: readonly [number, number]) =>
    [0, 1, 2].every((y) => [0, 1, 2].every((x) => pixels[((top + y) * width + left + x + 1) * channels - 1] === 255));
  return (
    [
      [middleX, 0],
      [middleX, height - 3],
      [0, middleY],
      [width - 3, middleY],
    ] as const
  ).every(opaque);
}

/** Only ever lowers a pixel's alpha, so corners a picture already has stay as they are. */
function cutCorners(pixels: Buffer, width: number, height: number, channels: number, radius: number): void {
  for (let y = 0; y < radius; y++) {
    for (let x = 0; x < radius; x++) {
      const distance = Math.hypot(radius - x - 0.5, radius - y - 0.5);
      const alpha = Math.round(255 * Math.min(1, Math.max(0, radius - distance + 0.5)));
      if (x + 0.5 > radius || y + 0.5 > radius || alpha === 255) continue;
      for (const column of [x, width - 1 - x]) {
        for (const row of [y, height - 1 - y]) {
          const at = (row * width + column + 1) * channels - 1;
          pixels[at] = Math.min(pixels[at]!, alpha);
        }
      }
    }
  }
}

function hashBytes(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

/** Goes into the file names of a picture's sizes, so that sizes made from other pixels get other names. */
function hashPicture({ pixels, width, height, channels }: DecodedPicture): string {
  return createHash("sha256").update(`${width}x${height}x${channels} `).update(pixels).digest("hex");
}

function hashString(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeProviderKey(value: string): string {
  return value.trim().toLowerCase();
}

function sourceUrlHost(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

function httpsImageUrls(urls: readonly string[] | null | undefined): string[] {
  return [...new Set((urls ?? []).map((url) => url.trim()).filter(isHttpsUrl))];
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}
