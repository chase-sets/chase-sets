import { crc32, inflateSync } from "node:zlib";

/** The most points a label image has. A page of letter paper has 34 million at 600 to the inch. */
export const maxLabelImagePoints = 40_000_000;

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The chunks that carry the picture. Everything else in a PNG is a note about it. */
const pictureChunks = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);

/** How many values a point has and the bit depths they come in, by PNG color type. */
const pngColors: Readonly<Record<number, Readonly<{ values: number; depths: readonly number[] }>>> = {
  0: { values: 1, depths: [1, 2, 4, 8, 16] },
  2: { values: 3, depths: [8, 16] },
  3: { values: 1, depths: [1, 2, 4, 8] },
  4: { values: 2, depths: [8, 16] },
  6: { values: 4, depths: [8, 16] },
};

/** Where each pass of an interlaced PNG starts and how far apart its points are: x, y, across, down. */
const interlacedPasses = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function damaged(): never {
  throw new Error("A label image is damaged or cut off.");
}

/**
 * The PNG with only the chunks that carry its picture. Throws unless it is whole. pdf-lib's decoder
 * never returns for picture data or a note that ends early, and it runs on the thread that serves
 * every request, so it may only be given what this returns.
 */
export function wholePng(bytes: Uint8Array): Uint8Array {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!pngSignature.every((byte, index) => file[index] === byte)) damaged();
  const kept: Buffer[] = [file.subarray(0, 8)];
  const data: Buffer[] = [];
  let header: Buffer | null = null;
  let palette = false;
  let ended = false;
  for (let at = 8; !ended; ) {
    if (at + 12 > file.length) damaged();
    const length = file.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > file.length) damaged();
    const type = file.toString("latin1", at + 4, at + 8);
    const content = file.subarray(at + 8, end - 4);
    if (type === "acTL" && (length < 4 || content.readUInt32BE(0) > 1))
      throw new Error("A label image must not be animated.");
    if (pictureChunks.has(type)) {
      if (crc32(file.subarray(at + 4, end - 4)) !== file.readUInt32BE(end - 4)) damaged();
      if ((type === "IHDR") !== (header === null)) damaged();
      if (type === "IHDR") header = content;
      if (type === "PLTE") palette = true;
      if (type === "IDAT") data.push(content);
      ended = type === "IEND";
      kept.push(file.subarray(at, end));
    }
    at = end;
  }

  if (header?.length !== 13) damaged();
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, colorType, compression, filter, interlace] = header.subarray(8) as unknown as number[];
  const color = pngColors[colorType!];
  if (!color?.depths.includes(depth!) || compression !== 0 || filter !== 0 || interlace! > 1) damaged();
  if (colorType === 3 && !palette) damaged();
  if (width < 1 || height < 1) damaged();
  if (width * height > maxLabelImagePoints) throw new Error("A label image is too large.");

  // Each row holds one byte that names its filter, then its points.
  const size = (across: number, down: number) =>
    across && down ? (1 + Math.ceil((across * color.values * depth!) / 8)) * down : 0;
  const expected = interlace
    ? interlacedPasses.reduce(
        (sum, [x, y, across, down]) =>
          sum + size(Math.ceil(Math.max(0, width - x) / across), Math.ceil(Math.max(0, height - y) / down)),
        0,
      )
    : size(width, height);
  // Throws when the data ends early, does not match its checksum or holds more than the picture.
  if (inflateSync(Buffer.concat(data), { maxOutputLength: expected }).length !== expected) damaged();
  return new Uint8Array(Buffer.concat(kept));
}

/**
 * The same JPEG. Throws unless it has a frame a PDF can show and reaches its end marker: pdf-lib reads
 * no further than the frame's header, so it would print the top part of a label that was cut off.
 */
export function wholeJpeg(bytes: Uint8Array): Uint8Array {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length < 4 || file.readUInt16BE(0) !== 0xffd8) damaged();
  let framed = false;
  for (let at = 2; ; ) {
    if (at + 4 > file.length) damaged();
    const marker = file.readUInt16BE(at);
    const length = file.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (marker < 0xffc0 || length < 2 || end > file.length) damaged();
    // Every frame marker but the three in that range that are something else.
    if (marker <= 0xffcf && ![0xffc4, 0xffc8, 0xffcc].includes(marker)) {
      if (length < 8 || file[at + 4] !== 8) damaged();
      const height = file.readUInt16BE(at + 5);
      const width = file.readUInt16BE(at + 7);
      if (!height || !width) damaged();
      if (width * height > maxLabelImagePoints) throw new Error("A label image is too large.");
      framed = true;
    }
    if (marker === 0xffda) {
      if (!framed || file.indexOf(Buffer.from([0xff, 0xd9]), end) < 0) damaged();
      return new Uint8Array(file);
    }
    at = end;
  }
}
