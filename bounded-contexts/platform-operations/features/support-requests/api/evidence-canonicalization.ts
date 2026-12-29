import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import sharp, { type Channels, type Sharp } from "sharp";
import {
  SUPPORT_EVIDENCE_ATTACHMENT_MAX_BYTES,
  isSupportEvidenceAttachmentContentType,
  type SupportEvidenceAttachmentContentType,
} from "../domain/attachment-policy";
import goldensJson from "./evidence-canonicalization.goldens.json" with { type: "json" };

export const SUPPORT_EVIDENCE_RASTER_PROFILE = "support-evidence-raster/v1";
// A default iPhone photo is 5712 x 4284, 24,470,208 pixels.
export const SUPPORT_EVIDENCE_MAX_PIXELS = 25_000_000;
// One photo at the pixel limit takes about 400 MiB while it is redrawn, and the API container has 1 GiB for everything.
export const SUPPORT_EVIDENCE_CANONICALIZATION_CONCURRENCY = 1;
export const SUPPORT_EVIDENCE_CANONICALIZATION_QUEUE_CAPACITY = 10;

// The decoder's cache would keep a progressive JPEG's memory, about 140 MiB, for photos that never come again.
sharp.cache(false);

export type SupportEvidenceEncoderFingerprint = Readonly<{
  profile: string;
  sharp: string;
  libvips: string;
  platform: string;
  arch: string;
  libc: string;
}>;

export type SupportEvidenceCanonicalizationInput = Readonly<{ body: Uint8Array; declaredContentType: string }>;

export type SupportEvidenceCanonicalImage = Readonly<{
  body: Uint8Array;
  contentType: SupportEvidenceAttachmentContentType;
  sha256: string;
  byteSize: number;
  profile: typeof SUPPORT_EVIDENCE_RASTER_PROFILE;
  fingerprint: SupportEvidenceEncoderFingerprint;
}>;

export type SupportEvidenceCanonicalizationRejection =
  | "unsupported-content-type"
  | "empty"
  | "encoded-too-large"
  | "signature-mismatch"
  | "animated"
  | "too-many-pixels"
  | "undecodable"
  | "canonical-too-large"
  | "busy"
  | "canonicalizer-unavailable";

export type SupportEvidenceCanonicalizationResult =
  | Readonly<{ kind: "canonical"; image: SupportEvidenceCanonicalImage }>
  | Readonly<{ kind: "rejected"; code: SupportEvidenceCanonicalizationRejection }>;

export type SupportEvidenceRaster = Readonly<{ pixels: Uint8Array; width: number; height: number; channels: Channels }>;

export type SupportEvidenceGoldens = Readonly<{
  profile: string;
  provenance: Readonly<Record<string, string>>;
  fixtures: readonly Readonly<{ file: string; declaredContentType: string; sha256: string }>[];
  fingerprints: readonly Readonly<{
    fingerprint: SupportEvidenceEncoderFingerprint;
    outputs: readonly Readonly<{ file: string; contentType: string; sha256: string; byteSize: number }>[];
  }>[];
}>;

export type SupportEvidenceGoldenSelfTestOutcome = "passed" | "fingerprint-without-goldens" | "golden-mismatch";

export type SupportEvidenceCanonicalizer = Readonly<{
  status: "certified" | "uncertified-development" | Exclude<SupportEvidenceGoldenSelfTestOutcome, "passed">;
  fingerprint: SupportEvidenceEncoderFingerprint;
  canonicalize(input: SupportEvidenceCanonicalizationInput): Promise<SupportEvidenceCanonicalizationResult>;
}>;

export type SupportEvidenceCanonicalizationQueue = Pick<SupportEvidenceCanonicalizer, "canonicalize">;

const COMMITTED_GOLDENS: SupportEvidenceGoldens = goldensJson;
const GOLDEN_FIXTURES = new URL("./__fixtures__/evidence/", import.meta.url);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP_ANIMATION_FLAG = 0x02;
const JPEG_START_OF_SCAN = 0xda;
const JPEG_APP1 = 0xe1;
const JPEG_APP2 = 0xe2;
const MPF_NUMBER_OF_IMAGES = 0xb001;
const MPF_ENTRY = 0xb002;
const MPF_ENTRY_BYTES = 16;
const MP_UNDEFINED = 0x000000;
// The large thumbnail types, from VGA to 16K.
const MP_SMALLEST_PREVIEW = 0x010001;
const MP_LARGEST_PREVIEW = 0x010005;
const MP_PRIMARY = 0x030000;
const MP_GAIN_MAP = 0x050000;
// The photo, a gain map and at most two previews.
const MAX_INDEXED_IMAGES = 4;
const COMPANION_SHAPE_TOLERANCE = 0.02;
const XMP_NAMESPACE = "http://ns.adobe.com/xap/1.0/\0";
const GAIN_MAP_XMP = [
  ["http://ns.adobe.com/hdr-gain-map/1.0/", ":GainMapMax"],
  ["http://ns.apple.com/HDRGainMap/1.0/", ":HDRGainMapVersion"],
] as const;
const ISO_GAIN_MAP_NAMESPACE = "urn:iso:std:iso:ts:21496:-1\0";
const ISO_GAIN_MAP_VERSION_BYTES = 4;
const TIFF_HEADER_BYTES = 8;
const TIFF_LONG = 4;
const TIFF_UNDEFINED = 7;

const SIGNATURES: Readonly<Record<SupportEvidenceAttachmentContentType, (body: Uint8Array) => boolean>> = {
  "image/jpeg": (body) => startsWith(body, [0xff, 0xd8, 0xff]),
  "image/png": (body) => startsWith(body, PNG_SIGNATURE),
  "image/webp": (body) => ascii(body, 0, 4) === "RIFF" && ascii(body, 8, 12) === "WEBP",
};

type ContainerRejection = Extract<SupportEvidenceCanonicalizationRejection, "animated" | "undecodable">;

// Extra frames and images live in the container (APNG acTL, WebP VP8X flag, JPEG MPF index); libvips would silently
// decode only the first. A JPEG's gain map or preview is no other picture, so it alone may be left behind.
const CONTAINER_REJECTION: Readonly<
  Record<SupportEvidenceAttachmentContentType, (body: Uint8Array) => ContainerRejection | undefined>
> = {
  "image/jpeg": (body) => jpegIndexRejection(body),
  "image/png": (body) => (pngDeclaresAnimation(body) ? "animated" : undefined),
  "image/webp": (body) => (webpDeclaresAnimation(body) ? "animated" : undefined),
};

const DECODER_FORMATS: Readonly<Record<SupportEvidenceAttachmentContentType, string>> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
};

const CANONICAL_ENCODINGS: Readonly<Record<SupportEvidenceAttachmentContentType, (image: Sharp) => Sharp>> = {
  "image/jpeg": (image) =>
    image.flatten({ background: "#ffffff" }).jpeg({ quality: 90, progressive: false, chromaSubsampling: "4:4:4" }),
  "image/png": (image) => image.png({ compressionLevel: 9, palette: false }),
  "image/webp": (image) => image.webp({ lossless: true, effort: 6 }),
};

let hostFingerprint: SupportEvidenceEncoderFingerprint | undefined;

export function supportEvidenceEncoderFingerprint(): SupportEvidenceEncoderFingerprint {
  hostFingerprint ??= Object.freeze({
    profile: SUPPORT_EVIDENCE_RASTER_PROFILE,
    sharp: sharp.versions.sharp,
    libvips: sharp.versions.vips,
    platform: process.platform,
    arch: process.arch,
    libc: hostLibc(),
  });
  return hostFingerprint;
}

// Sharp picks its prebuilt binary by libc family; detect-libc reads /usr/bin/ldd first, so this does too.
function hostLibc(): string {
  if (process.platform !== "linux") return "none";
  try {
    const ldd = readFileSync("/usr/bin/ldd", "utf8");
    return ldd.includes("musl") ? "musl" : ldd.includes("GNU C Library") ? "glibc" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function canonicalizeSupportEvidenceImage(
  input: SupportEvidenceCanonicalizationInput,
): Promise<SupportEvidenceCanonicalizationResult> {
  const contentType = input.declaredContentType.trim().toLowerCase();
  if (!isSupportEvidenceAttachmentContentType(contentType)) return rejected("unsupported-content-type");
  const { body } = input;
  if (body.byteLength === 0) return rejected("empty");
  if (body.byteLength > SUPPORT_EVIDENCE_ATTACHMENT_MAX_BYTES) return rejected("encoded-too-large");
  if (!SIGNATURES[contentType](body)) return rejected("signature-mismatch");
  const containerRejection = CONTAINER_REJECTION[contentType](body);
  if (containerRejection) return rejected(containerRejection);

  const raster = await decodeRaster(body, contentType);
  if ("code" in raster) return raster;
  const canonicalBody = await encodeSupportEvidenceRaster(raster, contentType);
  if (canonicalBody.byteLength > SUPPORT_EVIDENCE_ATTACHMENT_MAX_BYTES) return rejected("canonical-too-large");
  return {
    kind: "canonical",
    image: {
      body: canonicalBody,
      contentType,
      sha256: createHash("sha256").update(canonicalBody).digest("hex"),
      byteSize: canonicalBody.byteLength,
      profile: SUPPORT_EVIDENCE_RASTER_PROFILE,
      fingerprint: supportEvidenceEncoderFingerprint(),
    },
  };
}

// Encoding only the decoded raw sRGB pixels keeps every caller byte (metadata, density, trailing data) out of the output.
async function decodeRaster(
  body: Uint8Array,
  contentType: SupportEvidenceAttachmentContentType,
): Promise<SupportEvidenceRaster | Extract<SupportEvidenceCanonicalizationResult, { kind: "rejected" }>> {
  try {
    // metadata() reads headers only, so the pixel cap below applies before any pixel is decoded.
    const header = await sharp(body, { failOn: "warning", limitInputPixels: false }).metadata();
    if (header.format !== DECODER_FORMATS[contentType]) return rejected("signature-mismatch");
    if (header.width * header.height > SUPPORT_EVIDENCE_MAX_PIXELS) return rejected("too-many-pixels");
    const { data, info } = await sharp(body, { failOn: "warning", limitInputPixels: SUPPORT_EVIDENCE_MAX_PIXELS })
      .autoOrient()
      .toColourspace("srgb")
      // Sharp processes 16-bit inputs in P3; transforming to the sRGB profile converts every bit depth.
      .withIccProfile("srgb")
      .raw({ depth: "uchar" })
      .toBuffer({ resolveWithObject: true });
    return { pixels: data, width: info.width, height: info.height, channels: info.channels };
  } catch {
    return rejected("undecodable");
  }
}

export async function encodeSupportEvidenceRaster(
  raster: SupportEvidenceRaster,
  contentType: SupportEvidenceAttachmentContentType,
): Promise<Uint8Array> {
  const { pixels, width, height, channels } = raster;
  const encoded = await CANONICAL_ENCODINGS[contentType](
    sharp(pixels, { raw: { width, height, channels } }),
  ).toBuffer();
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

export async function runSupportEvidenceGoldenSelfTest(
  options: Readonly<{ fingerprint?: SupportEvidenceEncoderFingerprint; goldens?: SupportEvidenceGoldens }> = {},
): Promise<SupportEvidenceGoldenSelfTestOutcome> {
  const fingerprint = options.fingerprint ?? supportEvidenceEncoderFingerprint();
  const goldens = options.goldens ?? COMMITTED_GOLDENS;
  const certified = goldens.fingerprints.find((entry) => sameFingerprint(entry.fingerprint, fingerprint));
  if (!certified) return "fingerprint-without-goldens";
  if (goldens.fixtures.length === 0 || certified.outputs.length !== goldens.fixtures.length) return "golden-mismatch";

  for (const fixture of goldens.fixtures) {
    const body = new Uint8Array(await readFile(new URL(fixture.file, GOLDEN_FIXTURES)));
    const expected = certified.outputs.find((output) => output.file === fixture.file);
    if (!expected || createHash("sha256").update(body).digest("hex") !== fixture.sha256) return "golden-mismatch";
    const result = await canonicalizeSupportEvidenceImage({ body, declaredContentType: fixture.declaredContentType });
    if (
      result.kind !== "canonical" ||
      result.image.contentType !== expected.contentType ||
      result.image.sha256 !== expected.sha256 ||
      result.image.byteSize !== expected.byteSize
    ) {
      return "golden-mismatch";
    }
  }
  return "passed";
}

// Production-like hosts canonicalize only under a fingerprint whose goldens match on this host; any doubt fails closed.
export async function openSupportEvidenceCanonicalizer(
  options: Readonly<{ productionLike: boolean; selfTest?: () => Promise<SupportEvidenceGoldenSelfTestOutcome> }>,
): Promise<SupportEvidenceCanonicalizer> {
  const fingerprint = supportEvidenceEncoderFingerprint();
  if (!options.productionLike) {
    return { status: "uncertified-development", fingerprint, canonicalize: canonicalizeSupportEvidenceImage };
  }
  const selfTest = options.selfTest ?? (() => runSupportEvidenceGoldenSelfTest());
  const outcome = await selfTest().catch((): SupportEvidenceGoldenSelfTestOutcome => "golden-mismatch");
  if (outcome === "passed") {
    return { status: "certified", fingerprint, canonicalize: canonicalizeSupportEvidenceImage };
  }
  return { status: outcome, fingerprint, canonicalize: async () => rejected("canonicalizer-unavailable") };
}

// One queue per process bounds decode memory: a finishing decode hands its slot straight to the oldest waiter.
export function createSupportEvidenceCanonicalizationQueue(
  canonicalizer: Pick<SupportEvidenceCanonicalizer, "canonicalize">,
): SupportEvidenceCanonicalizationQueue {
  let active = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  return {
    async canonicalize(input) {
      if (active < SUPPORT_EVIDENCE_CANONICALIZATION_CONCURRENCY) active += 1;
      else if (waiting.length >= SUPPORT_EVIDENCE_CANONICALIZATION_QUEUE_CAPACITY) return rejected("busy");
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await canonicalizer.canonicalize(input);
      } finally {
        release();
      }
    },
  };
}

function webpDeclaresAnimation(body: Uint8Array): boolean {
  return ascii(body, 12, 16) === "VP8X" && ((body[20] ?? 0) & WEBP_ANIMATION_FLAG) !== 0;
}

// APNG requires acTL before the first IDAT, so the walk stops at image data.
function pngDeclaresAnimation(body: Uint8Array): boolean {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  for (let offset = PNG_SIGNATURE.length; offset + 8 <= body.byteLength; offset += 12 + view.getUint32(offset)) {
    const type = ascii(body, offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
  }
  return false;
}

type JpegFrame = Readonly<{ width: number; height: number }>;
type MpImage = Readonly<{ attributes: number; size: number; offset: number }>;

// A JPEG indexes further images (MPO, gain map, preview) only in an APP2 "MPF\0" segment before its first scan
// (CIPA DC-007). A header this walk cannot read is ambiguous about that index, so it is undecodable, never decoded.
// Only a rendering aid of the photo itself may stand beside it; any other image would be dropped without a word.
function jpegIndexRejection(body: Uint8Array): ContainerRejection | undefined {
  const indexes: number[] = [];
  const header = readJpegHeader(body, (marker, start, end) => {
    if (isMpfSegment(body, marker, start, end)) indexes.push(start + 4, end);
  });
  if (!header || indexes.length > 2) return "undecodable";
  const [mpHeader, mpEnd] = indexes;
  if (mpHeader === undefined) return undefined;
  const images = mpfIndexedImages(body.subarray(mpHeader, mpEnd));
  if (!images) return "undecodable";
  const [photo, ...others] = images;
  if (!photo || others.length === 0) return undefined;
  const { frame, scan } = header;
  const accompanied =
    images.length <= MAX_INDEXED_IMAGES &&
    (mpType(photo) === MP_PRIMARY || mpType(photo) === MP_UNDEFINED) &&
    frame !== undefined &&
    others.every((image) => {
      const start = mpHeader + image.offset;
      const end = start + image.size;
      return (
        start > scan && end <= body.byteLength && isCompanionImage(mpType(image), body.subarray(start, end), frame)
      );
    });
  return accompanied ? undefined : "animated";
}

// The type code with the data format bits above it, which are zero for a JPEG.
function mpType(image: MpImage): number {
  return image.attributes & 0x07ffffff;
}

function isMpfSegment(body: Uint8Array, marker: number, start: number, end: number): boolean {
  return marker === JPEG_APP2 && ascii(body, start, Math.min(end, start + 4)) === "MPF\0";
}

// A gain map or a reduced preview of the photo, in the photo's own shape. Phones often leave a gain map's type
// undefined, so then the image's own header has to say what it is.
function isCompanionImage(type: number, image: Uint8Array, photo: JpegFrame): boolean {
  if (!SIGNATURES["image/jpeg"](image)) return false;
  let indexesImages = false;
  let notesGainMap = false;
  const header = readJpegHeader(image, (marker, start, end) => {
    indexesImages ||= isMpfSegment(image, marker, start, end);
    notesGainMap ||= isGainMapNote(image, marker, start, end);
  });
  if (!header?.frame || indexesImages) return false;
  const { width, height } = header.frame;
  const [across, down] = [width * photo.height, height * photo.width];
  if (Math.abs(across - down) > COMPANION_SHAPE_TOLERANCE * Math.max(across, down)) return false;
  const [pixels, photoPixels] = [width * height, photo.width * photo.height];
  if (type >= MP_SMALLEST_PREVIEW && type <= MP_LARGEST_PREVIEW) return pixels < photoPixels;
  return (type === MP_GAIN_MAP || (type === MP_UNDEFINED && notesGainMap)) && pixels <= photoPixels;
}

// Ultra HDR and Apple describe a gain map in the XMP of the gain map itself, ISO 21496-1 in an APP2 segment. The photo
// beside it carries the ISO segment too, but holding only a version.
function isGainMapNote(body: Uint8Array, marker: number, start: number, end: number): boolean {
  if (marker === JPEG_APP2) {
    return (
      end - start > ISO_GAIN_MAP_NAMESPACE.length + ISO_GAIN_MAP_VERSION_BYTES &&
      ascii(body, start, start + ISO_GAIN_MAP_NAMESPACE.length) === ISO_GAIN_MAP_NAMESPACE
    );
  }
  if (marker !== JPEG_APP1 || end - start <= XMP_NAMESPACE.length) return false;
  if (ascii(body, start, start + XMP_NAMESPACE.length) !== XMP_NAMESPACE) return false;
  const xmp = Buffer.from(body.buffer, body.byteOffset + start, end - start);
  return GAIN_MAP_XMP.some(([namespace, property]) => xmp.includes(namespace) && xmp.includes(property));
}

// Walks the segments before the first scan, giving `visit` where each one's data starts and ends. Undefined when a
// segment does not fit the input. A header that states several frame sizes, or none, has no frame to rely on.
function readJpegHeader(
  body: Uint8Array,
  visit: (marker: number, start: number, end: number) => void,
): Readonly<{ frame: JpegFrame | undefined; scan: number }> | undefined {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let frames = 0;
  let frame: JpegFrame | undefined;
  for (let offset = 2; ; ) {
    while (body[offset] === 0xff && body[offset + 1] === 0xff) offset += 1;
    const marker = body[offset + 1];
    if (body[offset] !== 0xff || marker === undefined || offset + 4 > body.byteLength) return undefined;
    if (marker === JPEG_START_OF_SCAN) return { frame: frames === 1 ? frame : undefined, scan: offset };
    const end = offset + 2 + view.getUint16(offset + 2);
    if (end < offset + 4 || end > body.byteLength) return undefined;
    if (isStartOfFrame(marker)) {
      frames += 1;
      if (end >= offset + 9) frame = { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
    }
    visit(marker, offset + 4, end);
    offset = end;
  }
}

// SOF0 to SOF15, but not the Huffman table, extension and arithmetic conditioning markers that lie among them.
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

// The MP header is a TIFF header whose offsets count from its byte-order mark. Its index IFD, through its next-IFD word,
// must fit the segment after the TIFF header and state NumberOfImages once, as one LONG. Its MPEntry is UNDEFINED bytes
// holding exactly one 16-byte record per image inside the segment, clear of the TIFF header and of the index IFD.
function mpfIndexedImages(header: Uint8Array): readonly MpImage[] | undefined {
  const order = ascii(header, 0, 2);
  if (header.byteLength < TIFF_HEADER_BYTES || (order !== "II" && order !== "MM")) return undefined;
  const little = order === "II";
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const ifd = view.getUint32(4, little);
  if (view.getUint16(2, little) !== 42 || ifd < TIFF_HEADER_BYTES || ifd + 2 > header.byteLength) return undefined;
  const entriesEnd = ifd + 2 + 12 * view.getUint16(ifd, little);
  const ifdEnd = entriesEnd + 4;
  if (ifdEnd > header.byteLength) return undefined;

  const tags = new Map<number, Readonly<{ type: number; count: number; value: number }>>();
  for (let entry = ifd + 2; entry < entriesEnd; entry += 12) {
    const tag = view.getUint16(entry, little);
    if (tags.has(tag)) return undefined;
    tags.set(tag, {
      type: view.getUint16(entry + 2, little),
      count: view.getUint32(entry + 4, little),
      value: view.getUint32(entry + 8, little),
    });
  }
  const images = tags.get(MPF_NUMBER_OF_IMAGES);
  const records = tags.get(MPF_ENTRY);
  if (!images || images.type !== TIFF_LONG || images.count !== 1 || images.value < 1) return undefined;
  if (!records || records.type !== TIFF_UNDEFINED || records.count !== MPF_ENTRY_BYTES * images.value) return undefined;
  const [start, end] = [records.value, records.value + records.count];
  const clear = start >= TIFF_HEADER_BYTES && (end <= ifd || start >= ifdEnd);
  if (!clear || end > header.byteLength) return undefined;
  return Array.from({ length: images.value }, (_, index) => {
    const record = start + MPF_ENTRY_BYTES * index;
    return {
      attributes: view.getUint32(record, little),
      size: view.getUint32(record + 4, little),
      offset: view.getUint32(record + 8, little),
    };
  });
}

function sameFingerprint(left: SupportEvidenceEncoderFingerprint, right: SupportEvidenceEncoderFingerprint): boolean {
  return (
    left.profile === right.profile &&
    left.sharp === right.sharp &&
    left.libvips === right.libvips &&
    left.platform === right.platform &&
    left.arch === right.arch &&
    left.libc === right.libc
  );
}

function startsWith(body: Uint8Array, prefix: readonly number[]): boolean {
  return body.length >= prefix.length && prefix.every((byte, index) => body[index] === byte);
}

function ascii(body: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...body.subarray(start, end));
}

function rejected(code: SupportEvidenceCanonicalizationRejection) {
  return { kind: "rejected", code } as const;
}
