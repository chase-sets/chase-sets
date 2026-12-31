import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { crc32, deflateSync } from "node:zlib";

/** What is used here of the library that the TypeScript API makes its sheets with. It is one of Fulfillment's. */
type Said = Readonly<{ toString: () => string }>;
type Stream = Readonly<{ dict: Dictionary; getContents: () => Uint8Array }>;
type Dictionary = Readonly<{ entries: () => (readonly [Said, Said])[]; get: (name: Said) => Said | undefined }>;
type Page = Readonly<{
  node: Readonly<{ Contents: () => Said | undefined; Resources: () => Dictionary | undefined }>;
  getSize: () => Readonly<{ width: number; height: number }>;
  drawText: (text: string, options: Readonly<Record<string, unknown>>) => void;
  drawRectangle: (options: Readonly<Record<string, unknown>>) => void;
}>;
type Pdf = Readonly<{
  context: Readonly<{ lookup: (said: Said | undefined) => unknown }>;
  addPage: (sides: readonly [number, number]) => Page;
  getPages: () => readonly Page[];
  getTitle: () => string | undefined;
  getCreator: () => string | undefined;
  embedFont: (name: string) => Promise<unknown>;
  save: (options: Readonly<{ useObjectStreams: boolean }>) => Promise<Uint8Array>;
}>;
type Kind<Of> = abstract new (...given: never[]) => Of;
const library = createRequire(new URL("../../../../bounded-contexts/fulfillment/package.json", import.meta.url));
const { PDFDocument, PDFArray, PDFDict, PDFRawStream, decodePDFRawStream } = library("pdf-lib") as Readonly<{
  PDFDocument: Readonly<{ load: (bytes: Uint8Array) => Promise<Pdf>; create: () => Promise<Pdf> }>;
  PDFArray: Kind<Readonly<{ asArray: () => readonly Said[] }>>;
  PDFDict: Kind<Dictionary>;
  PDFRawStream: Kind<Stream>;
  decodePDFRawStream: (stream: Stream) => Readonly<{ decode: () => Uint8Array }>;
}>;

const latin = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Matrix = readonly [number, number, number, number, number, number];
const plain: Matrix = [1, 0, 0, 1, 0, 0];
/** What `one` does and then `other`. */
const then = (one: Matrix, other: Matrix): Matrix => {
  const [a, b, c, d, e, f] = one;
  const [g, h, i, j, k, l] = other;
  return [a * g + b * i, a * h + b * j, c * g + d * i, c * h + d * j, e * g + f * i + k, e * h + f * j + l];
};
const numbers = (said: unknown) =>
  String(said)
    .match(/-?[\d.]+(?:e-?\d+)?/gu)
    ?.map(Number) ?? [];

/** All that an object says, with what it refers to in its place. */
function whole(pdf: Pdf, said: Said | undefined, deep = 0): unknown {
  const found = pdf.context.lookup(said);
  if (deep > 20) return "too deep";
  if (found instanceof PDFRawStream)
    return [whole(pdf, found.dict as unknown as Said, deep + 1), hash(found.getContents())];
  if (found instanceof PDFDict)
    return Object.fromEntries(
      found
        .entries()
        .map(([name, value]) => [String(name), whole(pdf, value, deep + 1)] as const)
        // Nothing is said by what is empty, and the library adds some.
        .filter(([, value]) => value !== null && JSON.stringify(value) !== "{}")
        .sort(([left], [right]) => (left < right ? -1 : 1)),
    );
  if (found instanceof PDFArray) return found.asArray().map((value) => whole(pdf, value, deep + 1));
  return found === undefined || String(found) === "null" ? null : String(found);
}

/** What is drawn on each page of a sheet and where, however its writer said so. */
export async function laid(sheet: Uint8Array): Promise<string> {
  const pdf = await PDFDocument.load(sheet);
  const decoded = (stream: unknown) =>
    stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : new Uint8Array();
  const entry = (dictionary: Dictionary | undefined, name: string) =>
    pdf.context.lookup(dictionary?.entries().find(([key]) => String(key) === `/${name}`)?.[1]);
  const image = (stream: Stream): unknown => {
    const of = (name: string) => entry(stream.dict, name);
    const [width, height, color, bits] = ["Width", "Height", "ColorSpace", "BitsPerComponent"].map((name) =>
      String(of(name)),
    );
    if (String(of("Filter")) === "/DCTDecode")
      return { width, height, color, bits, decode: numbers(of("Decode")), jpeg: hash(stream.getContents()) };
    const points = decoded(stream);
    // One of the two writes a gray image in three colors.
    const colors =
      color === "/DeviceGray"
        ? Uint8Array.from({ length: points.length * 3 }, (_, n) => points[Math.floor(n / 3)]!)
        : points;
    const mask = of("SMask");
    return {
      width,
      height,
      bits,
      colors: hash(colors),
      mask: mask instanceof PDFRawStream ? hash(decoded(mask)) : null,
    };
  };
  const pages = pdf.getPages().map((page) => {
    const contents = pdf.context.lookup(page.node.Contents());
    const streams =
      contents instanceof PDFArray ? contents.asArray().map((one) => pdf.context.lookup(one)) : [contents];
    const words = streams
      .map((stream) => latin(decoded(stream)))
      .join("\n")
      .split(/\s+/u)
      .filter(Boolean);
    const drawn: unknown[] = [];
    const kept: Matrix[] = [];
    let now = plain;
    for (const [at, word] of words.entries()) {
      if (word === "q") kept.push(now);
      if (word === "Q") now = kept.pop() ?? plain;
      if (word === "cm") now = then(words.slice(at - 6, at).map(Number) as unknown as Matrix, now);
      if (word !== "Do") continue;
      const objects = entry(page.node.Resources(), "XObject") as Dictionary;
      const object = entry(objects, words[at - 1]!.slice(1));
      if (!(object instanceof PDFRawStream)) throw new Error(`nothing is called ${words[at - 1]}`);
      const isForm = String(entry(object.dict, "Subtype")) === "/Form";
      const of = (name: string) => numbers(entry(object.dict, name));
      const place = isForm ? then(of("Matrix") as unknown as Matrix, now) : now;
      const [left, bottom, right, top] = isForm ? (of("BBox") as [number, number, number, number]) : [0, 0, 1, 1];
      const corners = [
        [left, bottom],
        [right, bottom],
        [right, top],
      ].map(([x, y]) =>
        then([1, 0, 0, 1, x!, y!], place)
          .slice(4)
          .map((side) => Math.round(side * 1_000) / 1_000 || 0),
      );
      drawn.push(
        isForm
          ? {
              corners,
              says: hash(Buffer.from(latin(decoded(object)).split(/\s+/u).filter(Boolean).join(" "), "latin1")),
              with: whole(pdf, entry(object.dict, "Resources") as Said | undefined),
            }
          : { corners, ...(image(object) as object) },
      );
    }
    return { size: page.getSize(), drawn };
  });
  return JSON.stringify({ title: pdf.getTitle(), creator: pdf.getCreator(), pages });
}

/** A label as a carrier may send it: a page of these sides for each, with a font and something drawn. */
export async function label(text: string, pages: readonly (readonly [number, number])[], useObjectStreams = false) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont("Helvetica-Bold");
  for (const [n, sides] of pages.entries()) {
    const page = pdf.addPage(sides);
    page.drawRectangle({ x: 10, y: 10, width: sides[0] - 20, height: 40 });
    page.drawText(`${text}, page ${n + 1} (of \\ ${pages.length})`, { x: 12, y: 80, size: 11, font });
  }
  return Buffer.from(await pdf.save({ useObjectStreams }));
}

/** The same drawn by hand: its page begins elsewhere, is turned, and has what it needs from the pages above it. */
export function written(change: (text: string) => string = (text) => text) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [10 20 298 452] /Resources << /Font << /F1 6 0 R >> /Other [1 (a \\) b) <00ff>] >> >>",
    "<< /Type /Page /Parent 2 0 R /Rotate 90 /Contents [4 0 R 5 0 R] >>",
    "<< /Length 7 0 R >>\nstream\nq 2 0 0 2 10 20 cm BT /F1 12 Tf\nendstream",
    "<< /Length 24 >>\nstream\n(by hand) Tj ET 0 0 9 9 re f Q\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
    "31",
  ];
  let text = "%PDF-1.4\n";
  const starts = objects.map((said, n) => {
    const at = text.length;
    text += `${n + 1} 0 obj\n${said}\nendobj\n`;
    return at;
  });
  const table = starts.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`;
  return Buffer.from(change(text), "latin1");
}

/** An image of 8 bits, in gray (0), colors (2) or either with what is seen through (4, 6). */
export function png(kind: 0 | 2 | 4 | 6, width: number, height: number, point: (at: number) => number) {
  const each = { 0: 1, 2: 3, 4: 2, 6: 4 }[kind];
  const rows = Buffer.alloc((width * each + 1) * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width * each; x += 1) rows[y * (width * each + 1) + 1 + x] = point(y * width * each + x) & 0xff;
  const chunk = (name: string, said: Buffer) => {
    const named = Buffer.concat([Buffer.from(name, "latin1"), said]);
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(said.length);
    check.writeUInt32BE(crc32(named));
    return Buffer.concat([length, named, check]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, kind, 0, 0, 0], 8);
  const start = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([start, chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** A photo of 4 by 6 points of as many bytes as are wanted. No reader here looks into its points. */
export function jpeg(colors: 1 | 3 | 4, length = 64) {
  const all = Buffer.alloc(length, 0x55);
  all.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8, 0, 6, 0, 4, colors]);
  all.set([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0], 21);
  all.set([0xff, 0xd9], length - 2);
  return all;
}
