// @vitest-environment node
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  canonicalizeSupportEvidenceImage,
  type SupportEvidenceCanonicalizationResult,
} from "./evidence-canonicalization";

// Multi-Picture Format (CIPA DC-007) image types.
const PRIMARY = 0x030000;
const UNDEFINED = 0;
const PREVIEW_FULL_HD = 0x010002;
const PANORAMA = 0x020001;
const DISPARITY = 0x020002;
const MULTI_ANGLE = 0x020003;
const GAIN_MAP = 0x050000;

const XMP = "http://ns.adobe.com/xap/1.0/\0";
const GAIN_MAP_XMP = `${XMP}<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="2.3" hdrgm:HDRCapacityMax="2.3"/></rdf:RDF></x:xmpmeta>`;
const APPLE_GAIN_MAP_XMP = `${XMP}<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/"><HDRGainMap:HDRGainMapVersion>65536</HDRGainMap:HDRGainMapVersion></rdf:Description></rdf:RDF></x:xmpmeta>`;
const ISO_NAMESPACE = "urn:iso:std:iso:ts:21496:-1\0";
const ISO_GAIN_MAP = ISO_NAMESPACE + "\0".repeat(61);

type Extra = Readonly<{ type: number; body: Uint8Array; at?: number; size?: number }>;

function segment(marker: number, payload: string | Uint8Array): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "latin1") : Buffer.from(payload);
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(data.byteLength + 2, 2);
  return Buffer.concat([header, data]);
}

function withSegments(jpeg: Uint8Array, ...segments: Buffer[]): Uint8Array {
  return new Uint8Array(Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]));
}

async function jpeg(width: number, height: number, background = "#c86432"): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background } })
      .jpeg()
      .toBuffer(),
  );
}

/** The file layout a phone writes: the shown picture, whose index lists every picture, then the others behind it. */
function indexed(primary: Uint8Array, extras: readonly Extra[], primaryType = PRIMARY): Uint8Array {
  const records = extras.length + 1;
  const mpf = Buffer.alloc(4 + 50 + 16 * records);
  mpf.write("MPF\0MM", 0, "latin1");
  mpf.writeUInt16BE(42, 6);
  mpf.writeUInt32BE(8, 8);
  mpf.writeUInt16BE(3, 12);
  for (const [index, [tag, type, count, value]] of [
    [0xb000, 7, 4, 0x30313030],
    [0xb001, 4, 1, records],
    [0xb002, 7, 16 * records, 50],
  ].entries()) {
    mpf.writeUInt16BE(tag!, 14 + 12 * index);
    mpf.writeUInt16BE(type!, 16 + 12 * index);
    mpf.writeUInt32BE(count!, 18 + 12 * index);
    mpf.writeUInt32BE(value!, 22 + 12 * index);
  }
  const primarySize = primary.byteLength + mpf.byteLength + 4;
  const mpHeader = 2 + 4 + 4;
  mpf.writeUInt32BE(primaryType, 54);
  mpf.writeUInt32BE(primarySize, 58);
  let end = primarySize;
  for (const [index, extra] of extras.entries()) {
    const record = 54 + 16 * (index + 1);
    mpf.writeUInt32BE(extra.type, record);
    mpf.writeUInt32BE(extra.size ?? extra.body.byteLength, record + 4);
    mpf.writeUInt32BE((extra.at ?? end) - mpHeader, record + 8);
    end += extra.body.byteLength;
  }
  return new Uint8Array(Buffer.concat([withSegments(primary, segment(0xe2, mpf)), ...extras.map(({ body }) => body)]));
}

const accept = (body: Uint8Array) => canonicalizeSupportEvidenceImage({ body, declaredContentType: "image/jpeg" });

function stored(result: SupportEvidenceCanonicalizationResult): Buffer {
  if (result.kind !== "canonical") throw new Error(`refused as ${result.code}`);
  return Buffer.from(result.image.body);
}

const primary = await jpeg(400, 300);
const gainMap = withSegments(await jpeg(100, 75, "#808080"), segment(0xe1, GAIN_MAP_XMP));
const second = await jpeg(400, 300, "#3264c8");
const small = await jpeg(200, 150, "#3264c8");

describe("photos from current phones", () => {
  it("accepts a default 24 megapixel iPhone photo, 5712 x 4284", async () => {
    const image = stored(await accept(await jpeg(5712, 4284)));
    expect(await sharp(image).metadata()).toMatchObject({ width: 5712, height: 4284 });
  }, 60_000);

  it.each<[string, () => Promise<readonly Extra[]> | readonly Extra[]]>([
    ["an Ultra HDR gain map", () => [{ type: UNDEFINED, body: gainMap }]],
    [
      "an ISO 21496-1 gain map",
      async () => [{ type: UNDEFINED, body: withSegments(await jpeg(200, 150), segment(0xe2, ISO_GAIN_MAP)) }],
    ],
    [
      "an Apple gain map",
      async () => [{ type: UNDEFINED, body: withSegments(await jpeg(200, 150), segment(0xe1, APPLE_GAIN_MAP_XMP)) }],
    ],
    ["a gain map known by its picture type", async () => [{ type: GAIN_MAP, body: await jpeg(100, 75) }]],
    [
      "a gain map as large as the photo",
      async () => [{ type: UNDEFINED, body: withSegments(await jpeg(400, 300), segment(0xe1, GAIN_MAP_XMP)) }],
    ],
    ["a reduced preview", async () => [{ type: PREVIEW_FULL_HD, body: await jpeg(200, 150) }]],
    [
      "a preview and a gain map",
      async () => [
        { type: PREVIEW_FULL_HD, body: await jpeg(200, 150) },
        { type: UNDEFINED, body: gainMap },
      ],
    ],
  ])("stores only the photo from a JPEG that also holds %s", async (_name, extras) => {
    const image = stored(await accept(indexed(primary, await extras())));
    expect(image.equals(stored(await accept(primary)))).toBe(true);
  });
});

describe("JPEGs that hold other pictures", () => {
  const animated = { kind: "rejected", code: "animated" };

  it.each<[string, () => Promise<Uint8Array> | Uint8Array]>([
    ["a stereo pair", () => indexed(primary, [{ type: DISPARITY, body: second }], DISPARITY)],
    ["a panorama", () => indexed(primary, [{ type: PANORAMA, body: second }], PANORAMA)],
    ["a multi-angle set", () => indexed(primary, [{ type: MULTI_ANGLE, body: second }], MULTI_ANGLE)],
    ["a burst of pictures without a type", () => indexed(primary, [{ type: UNDEFINED, body: second }])],
    ["a smaller picture without a type", () => indexed(primary, [{ type: UNDEFINED, body: small }])],
    ["a second primary picture", () => indexed(primary, [{ type: PRIMARY, body: small }])],
    [
      "a gain map and another picture",
      () =>
        indexed(primary, [
          { type: UNDEFINED, body: gainMap },
          { type: UNDEFINED, body: small },
        ]),
    ],
    ["a stereo view that also claims to be a gain map", () => indexed(primary, [{ type: DISPARITY, body: gainMap }])],
    [
      "a gain map listed by a picture of a panorama",
      () => indexed(primary, [{ type: UNDEFINED, body: gainMap }], PANORAMA),
    ],
    ["a preview as large as the photo", () => indexed(primary, [{ type: PREVIEW_FULL_HD, body: second }])],
    [
      "a preview of another shape",
      async () => indexed(primary, [{ type: PREVIEW_FULL_HD, body: await jpeg(150, 200) }]),
    ],
    [
      "a gain map of another shape",
      async () =>
        indexed(primary, [{ type: UNDEFINED, body: withSegments(await jpeg(100, 100), segment(0xe1, GAIN_MAP_XMP)) }]),
    ],
    [
      "a gain map larger than the photo",
      async () =>
        indexed(primary, [{ type: UNDEFINED, body: withSegments(await jpeg(800, 600), segment(0xe1, GAIN_MAP_XMP)) }]),
    ],
    [
      "more companions than a camera writes",
      () =>
        indexed(
          primary,
          Array.from({ length: 4 }, () => ({ type: UNDEFINED, body: gainMap })),
        ),
    ],
  ])("refuses %s", async (_name, body) => {
    expect(await accept(await body())).toStrictEqual(animated);
  });

  it.each<[string, () => Uint8Array]>([
    [
      "past the end of the file",
      () => indexed(primary, [{ type: UNDEFINED, body: gainMap, size: gainMap.length + 1 }]),
    ],
    ["at an offset past the file", () => indexed(primary, [{ type: UNDEFINED, body: gainMap, at: 0x7fffffff }])],
    [
      "with the largest size and offset",
      () => indexed(primary, [{ type: UNDEFINED, body: gainMap, at: 0xffffffff, size: 0xffffffff }]),
    ],
    ["over the photo itself", () => indexed(primary, [{ type: PREVIEW_FULL_HD, body: small, at: 10 }])],
    ["with no bytes", () => indexed(primary, [{ type: UNDEFINED, body: gainMap, size: 0 }])],
    ["cut inside its header", () => indexed(primary, [{ type: UNDEFINED, body: gainMap, size: 40 }])],
    ["in another data format", () => indexed(primary, [{ type: 0x01000000, body: gainMap }])],
    ["that is no JPEG", () => indexed(primary, [{ type: UNDEFINED, body: new Uint8Array(gainMap.length) }])],
    [
      "that lists pictures of its own",
      () => indexed(primary, [{ type: UNDEFINED, body: indexed(gainMap, [{ type: UNDEFINED, body: small }]) }]),
    ],
    [
      "whose gain map note stands after its picture",
      () =>
        indexed(primary, [
          { type: UNDEFINED, body: new Uint8Array(Buffer.concat([small, segment(0xe1, GAIN_MAP_XMP)])) },
        ]),
    ],
    [
      "whose ISO 21496-1 segment holds only a version",
      () =>
        indexed(primary, [
          { type: UNDEFINED, body: withSegments(small, segment(0xe2, ISO_NAMESPACE + "\0".repeat(4))) },
        ]),
    ],
    [
      "whose gain map note is only a comment",
      () => indexed(primary, [{ type: UNDEFINED, body: withSegments(small, segment(0xfe, GAIN_MAP_XMP)) }]),
    ],
    [
      "whose note names the namespace but no gain map",
      () =>
        indexed(primary, [
          {
            type: UNDEFINED,
            body: withSegments(small, segment(0xe1, `${XMP}<x xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/"/>`)),
          },
        ]),
    ],
  ])("refuses an indexed picture %s", async (_name, body) => {
    expect(await accept(body())).toStrictEqual(animated);
  });

  it("looks at no gain map note in the photo itself for a picture that carries none", async () => {
    const noted = withSegments(primary, segment(0xe1, GAIN_MAP_XMP));
    expect(await accept(indexed(noted, [{ type: UNDEFINED, body: small }]))).toStrictEqual(animated);
  });
});
