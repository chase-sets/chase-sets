// @vitest-environment node
import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { module as fulfillmentModule } from "@chase-sets/fulfillment";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPlatformApiHost } from "../src/app";
import { openPlatformSupportEvidenceCanonicalizer } from "../src/bootstrap-storage";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

type FulfillmentServices = ReturnType<typeof fulfillmentModule.createServices>;

/** A wide picture, red on its left and blue on its right, whose camera tagged it to be shown a quarter turn clockwise. */
async function taggedPhoto(format: "jpeg" | "png" | "webp") {
  const half = { width: 60, height: 80, channels: 3 as const };
  const blue = await sharp({ create: { ...half, background: "#0000ff" } })
    .png()
    .toBuffer();
  return new Uint8Array(
    await sharp({ create: { ...half, width: 120, background: "#ff0000" } })
      .composite([{ input: blue, left: 60, top: 0 }])
      .withExif({
        IFD0: { Make: "caller-camera-marker" },
        IFD3: {
          GPSLatitudeRef: "N",
          GPSLatitude: "41/1 52/1 30/1",
          GPSLongitudeRef: "W",
          GPSLongitude: "87/1 37/1 0/1",
        },
      })
      .withMetadata({ orientation: 6 })
      .toFormat(format, { quality: 95 })
      .toBuffer(),
  );
}

/** The return-intake services the real host builds, over an in-memory private store. */
async function withReturnShipments(run: (services: FulfillmentServices["returnShipments"]) => Promise<void>) {
  const pools = createPlatformApiPools({
    runtimeProfile: "public",
    sharedDatabaseUrl: "postgresql://localhost/shared",
    contextDatabaseUrls: {},
    port: 6182,
  });
  const create = vi.spyOn(fulfillmentModule, "createServices");
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  try {
    createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        returnIntakeEvidenceStorage: {
          async putObject(input: { key: string; body: Uint8Array; contentType: string }) {
            objects.set(input.key, { body: input.body, contentType: input.contentType });
            return { key: input.key, publicUrl: "private" };
          },
          getObject: async (key: string) => objects.get(key) ?? null,
          deleteObjects: vi.fn(),
        },
        returnIntakeEvidenceCanonicalizer: await openPlatformSupportEvidenceCanonicalizer(false),
      },
    });
    await run((create.mock.results[0]!.value as FulfillmentServices).returnShipments);
  } finally {
    create.mockRestore();
    await closePlatformApiPools(pools);
  }
}

describe("return intake evidence", () => {
  it.each(["jpeg", "png", "webp"] as const)(
    "stores a facility's %s upright and without its camera or location",
    async (format) => {
      const body = await taggedPhoto(format);
      const uploaded = await sharp(body).metadata();
      expect([uploaded.width, uploaded.height, uploaded.orientation]).toEqual([120, 80, 6]);
      expect(Buffer.from(body).includes("caller-camera-marker")).toBe(true);
      // The Exif pointer to a GPS block (tag 0x8825), in the block's little-endian order.
      expect(uploaded.exif?.includes(Buffer.from([0x25, 0x88, 0x04, 0x00]))).toBe(true);

      await withReturnShipments(async (services) => {
        const attachment = await services.uploadEvidence({
          facilityId: "fac_east",
          uploadedAt: "2026-07-14T12:00:00.000Z",
          upload: { body, contentType: `image/${format}`, filename: "package" },
        });
        const stored = (await services.getEvidence(attachment.storageKey))!;

        expect(Buffer.from(stored.body).includes("caller-camera-marker")).toBe(false);
        const metadata = await sharp(stored.body).metadata();
        expect([metadata.exif, metadata.xmp, metadata.iptc, metadata.orientation]).toEqual([
          undefined,
          undefined,
          undefined,
          undefined,
        ]);
        expect([metadata.format, metadata.width, metadata.height]).toEqual([format, 80, 120]);
        const { data, info } = await sharp(stored.body).raw().toBuffer({ resolveWithObject: true });
        const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * info.channels).subarray(0, 3)];
        const [top, bottom] = [at(40, 20), at(40, 100)];
        expect(top[0]! > 240 && top[2]! < 15, `red above: ${top}`).toBe(true);
        expect(bottom[2]! > 240 && bottom[0]! < 15, `blue below: ${bottom}`).toBe(true);

        expect(attachment).toMatchObject({
          contentType: `image/${format}`,
          byteSize: stored.body.byteLength,
          sha256: createHash("sha256").update(stored.body).digest("hex"),
        });
        await expect(services.verifyEvidence("fac_east", [attachment])).resolves.toBeUndefined();
      });
    },
  );

  it("stores a default 24 megapixel iPhone photo, 5712 x 4284", async () => {
    const body = new Uint8Array(
      await sharp({ create: { width: 5712, height: 4284, channels: 3, background: "#c86432" } })
        .jpeg()
        .toBuffer(),
    );
    await withReturnShipments(async (services) => {
      const attachment = await services.uploadEvidence({
        facilityId: "fac_east",
        uploadedAt: "2026-07-14T12:00:00.000Z",
        upload: { body, contentType: "image/jpeg", filename: "package.jpg" },
      });
      const stored = (await services.getEvidence(attachment.storageKey))!;
      expect(await sharp(stored.body).metadata()).toMatchObject({ width: 5712, height: 4284 });
    });
  }, 60_000);
});
