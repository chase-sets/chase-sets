import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { wholeJpeg, wholePng } from "../api/label-image";
import { labelSheet } from "../api/label-sheets";

function chunk(type: string, content: Uint8Array = new Uint8Array()) {
  const named = Buffer.concat([Buffer.from(type, "latin1"), content]);
  const whole = Buffer.alloc(named.length + 8);
  whole.writeUInt32BE(content.length, 0);
  named.copy(whole, 4);
  whole.writeUInt32BE(crc32(named), named.length + 4);
  return whole;
}

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type Shape = Partial<{ width: number; height: number; depth: number; colorType: number; interlace: number }>;

function header({ width = 60, height = 90, depth = 8, colorType = 0, interlace = 0 }: Shape = {}) {
  const content = Buffer.alloc(13);
  content.writeUInt32BE(width, 0);
  content.writeUInt32BE(height, 4);
  content.set([depth, colorType, 0, 0, interlace], 8);
  return chunk("IHDR", content);
}

/** The rows of a 60 by 90 gray label, each with its filter byte, with points that do not pack well. */
const rows = Buffer.from(Array.from({ length: 61 * 90 }, (_, index) => (index % 61 ? (index * 7919) & 255 : 0)));
const packed = deflateSync(rows);
const png = (data: Uint8Array = packed, shape?: Shape, ...others: Uint8Array[]) =>
  new Uint8Array(Buffer.concat([signature, header(shape), ...others, chunk("IDAT", data), chunk("IEND")]));

const jpeg = Uint8Array.from([
  ...[0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0],
  ...[0xff, 0xc0, 0, 11, 8, 0, 2, 0, 2, 1, 1, 17, 0],
  ...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 3, 0xff, 0xd9],
]);

/** Makes a sheet of one PNG in a process of its own, which can be stopped when it does not come back. */
function sheetElsewhere(bytes: Uint8Array) {
  const script = `
    import { labelSheet } from ${JSON.stringify(new URL("../api/label-sheets.ts", import.meta.url).href)};
    const bytes = new Uint8Array(Buffer.from(${JSON.stringify(Buffer.from(bytes).toString("base64"))}, "base64"));
    const said = await labelSheet("4x6", [{ contentType: "image/png", bytes }]).then(() => "made", () => "refused");
    process.stdout.write(said);`;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: fileURLToPath(new URL("../../../../..", import.meta.url)),
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  return child.signal ? "never came back" : child.stdout || child.stderr;
}

describe("label images", () => {
  it("answers for a PNG label that ends early", { timeout: 180_000 }, () => {
    const whole = png();
    expect(sheetElsewhere(whole)).toBe("made");
    expect(sheetElsewhere(whole.subarray(0, whole.length / 2))).toBe("refused");
    // Every chunk is in order here and only the picture inside them is cut off.
    expect(sheetElsewhere(png(packed.subarray(0, packed.length / 2)))).toBe("refused");
  });

  it("puts a whole image on a sheet, whatever notes come with it", async () => {
    const note = chunk("iTXt", Buffer.from("a note that never ends"));
    const pdf = await labelSheet("4x6", [
      { contentType: "image/png", bytes: png(packed, undefined, note) },
      { contentType: "image/jpeg", bytes: jpeg },
    ]);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(2);
    expect(wholePng(png(packed, undefined, note))).toEqual(png());
  });

  it("reads each kind of PNG a label may be", () => {
    const palette = chunk("PLTE", new Uint8Array(6));
    // The bytes a 5 by 3 image unpacks to: a filter byte and the points of each row, or of each pass's rows.
    for (const [shape, size, ...others] of [
      [{ depth: 1 }, 3 * 2],
      [{ depth: 16 }, 3 * 11],
      [{ colorType: 2 }, 3 * 16],
      [{ colorType: 3, depth: 1 }, 3 * 2, palette],
      [{ colorType: 4 }, 3 * 11],
      [{ colorType: 6 }, 3 * 21],
      [{ interlace: 1 }, 2 + 2 + 2 + 4 + 2 * 3 + 6],
    ] as [Shape, number, ...Uint8Array[]][]) {
      const of = (length: number) =>
        png(deflateSync(new Uint8Array(length)), { width: 5, height: 3, ...shape }, ...others);
      expect(() => wholePng(of(size)), JSON.stringify(shape)).not.toThrow();
      expect(() => wholePng(of(size - 1)), JSON.stringify(shape)).toThrow(/damaged/);
      expect(() => wholePng(of(size + 1)), JSON.stringify(shape)).toThrow();
    }
  });

  it("refuses a PNG cut off anywhere", () => {
    const whole = png();
    for (let length = 0; length < whole.length; length += 1)
      expect(() => wholePng(whole.subarray(0, length)), String(length)).toThrow();
  });

  it("refuses a PNG that is changed, animated, too large or says what it is not", () => {
    const changed = png();
    changed[100]! ^= 1;
    expect(() => wholePng(changed)).toThrow(/damaged/);
    const frames = (count: number) => chunk("acTL", Uint8Array.from([0, 0, 0, count, 0, 0, 0, 0]));
    expect(() => wholePng(png(packed, undefined, frames(2)))).toThrow(/animated/);
    expect(wholePng(png(packed, undefined, frames(1)))).toEqual(png());
    expect(() => wholePng(png(packed, { width: 40_000, height: 1_001 }))).toThrow(/too large/);
    for (const shape of [{ width: 0 }, { depth: 3 }, { colorType: 5 }, { colorType: 3 }, { interlace: 2 }])
      expect(() => wholePng(png(packed, shape)), JSON.stringify(shape)).toThrow(/damaged/);
  });

  it("refuses a JPEG that is cut off or shows nothing", () => {
    expect(wholeJpeg(jpeg)).toEqual(jpeg);
    for (let length = 0; length < jpeg.length; length += 1)
      expect(() => wholeJpeg(jpeg.subarray(0, length)), String(length)).toThrow(/damaged/);
    const flat = Uint8Array.from(jpeg);
    flat[14] = 0;
    expect(() => wholeJpeg(flat)).toThrow(/damaged/);
  });
});
