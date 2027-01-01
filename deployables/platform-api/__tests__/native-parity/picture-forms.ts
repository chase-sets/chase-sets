import sharp from "sharp";

export type File = Readonly<{ name: string; type?: string | undefined; body: Buffer }>;
/** A part of a form: what a field says, or a file. */
export type Part = readonly [name: string, said: string | File];
const boundary = "parity-form";
export const multipart = { "content-type": `multipart/form-data; boundary=${boundary}` } as const;
export const form = (...parts: readonly Part[]) =>
  Buffer.concat([
    ...parts.flatMap(([name, said]) => {
      const file = typeof said === "string" ? undefined : said;
      const type = file?.type === undefined ? "" : `\r\nContent-Type: ${file.type}`;
      const about = file ? `; filename="${file.name}"${type}` : "";
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${about}\r\n\r\n`;
      return [Buffer.from(head), typeof said === "string" ? Buffer.from(said) : said.body, Buffer.from("\r\n")];
    }),
    Buffer.from(`--${boundary}--\r\n`),
  ]);

type Tone = (x: number, y: number, channel: number) => number;
/** A picture before it is written as a file. */
const pixels = (width: number, height: number, channels: 1 | 3 | 4, tone: Tone) => {
  const raw = Buffer.alloc(width * height * channels);
  for (let at = 0; at < raw.length; at += 1) {
    const pixel = Math.floor(at / channels);
    raw[at] = tone(pixel % width, Math.floor(pixel / width), at % channels) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels } });
};
const shades: Tone = (x, y, channel) => (x * (channel + 2) + y * 3 + (x >> 4) * (y >> 4) * 37) % 251;
const isEdge = (x: number, y: number) => x < 20 || y < 30 || x > 280 || y > 380;
const drawings = {
  // Lying on its side, as a phone writes it.
  turned: () => pixels(640, 400, 3, shades).withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer(),
  // One can see through parts of it, and nobody sees its edge.
  edged: () =>
    pixels(300, 420, 4, (x, y, c) => (c < 3 ? shades(x, y, c) : isEdge(x, y) ? 0 : 90 + (x % 160)))
      .png()
      .toBuffer(),
  grey: () => pixels(200, 260, 1, shades).jpeg().toBuffer(),
  // Larger than every size that is made of it.
  large: () => pixels(1_300, 1_800, 3, shades).webp({ quality: 80 }).toBuffer(),
  small: () => pixels(40, 56, 3, shades).png().toBuffer(),
} as const;
type Drawing = keyof typeof drawings;
const types = {
  turned: "image/jpeg",
  edged: "image/png",
  grey: "image/jpeg",
  large: "image/webp",
  small: "image/png",
} as const;
const drawn = new Map<Drawing, Promise<Buffer>>();
export async function draw(which: Drawing, more: Partial<File> = {}): Promise<File> {
  const body = drawn.get(which) ?? drawings[which]();
  drawn.set(which, body);
  return { name: `${which}.img`, type: types[which], body: await body, ...more };
}
