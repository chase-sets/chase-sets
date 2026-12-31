import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createS3ObjectStorage } from "@chase-sets/object-storage";

/** What a bucket keeps under a key. One that has another status than 200 is refused with it. */
export type Kept = Readonly<{ body: Buffer | string; type?: string; status?: number }>;
export type Pictures = Readonly<{ keep: (key: string, kept: Kept) => void; close: () => Promise<void> }>;

const bucket = "parity-pictures";
const region = "us-east-1";
/** Who asks. The keys are nobody's. */
const typescript = { accessKeyId: "TYPESCRIPT", secretAccessKey: "offline" };
const native = { accessKeyId: "NATIVE", secretAccessKey: "offline" };
/** Where the bucket is, once it was started. */
let endpoint = "http://127.0.0.1:9";

/** The bucket as `main.ts` gives it to the TypeScript API. */
export const pictureStorage = () =>
  createS3ObjectStorage({
    bucket,
    region,
    endpoint,
    ...typescript,
    forcePathStyle: true,
    publicBaseUrl: "private://pictures",
  });

/** The same bucket for the native host. */
export const pictureSettings = () => ({
  MARKETPLACE_LISTING_PHOTO_STORAGE_KIND: "s3",
  MARKETPLACE_LISTING_PHOTO_S3_BUCKET: bucket,
  MARKETPLACE_LISTING_PHOTO_S3_REGION: region,
  MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT: endpoint,
  MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID: native.accessKeyId,
  MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY: native.secretAccessKey,
  MARKETPLACE_LISTING_PHOTO_S3_FORCE_PATH_STYLE: "true",
});

const refusal = (code: string) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`;

/** Stands in for the bucket on this machine. It is only read. */
export async function startPictures(): Promise<Pictures> {
  const objects = new Map<string, Kept>();
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", endpoint).pathname);
    const signed = request.headers.authorization ?? "";
    const isKnown = [typescript, native].some(({ accessKeyId }) => signed.includes(`Credential=${accessKeyId}/`));
    const kept = path.startsWith(`/${bucket}/`) ? objects.get(path.slice(bucket.length + 2)) : undefined;
    const status = !isKnown || request.method !== "GET" ? 403 : (kept?.status ?? (kept ? 200 : 404));
    if (status !== 200)
      return void response
        .writeHead(status, { "content-type": "application/xml" })
        .end(refusal(status === 404 ? "NoSuchKey" : "AccessDenied"));
    const { body, type } = kept!;
    response.writeHead(200, { "content-length": Buffer.byteLength(body), ...(type ? { "content-type": type } : {}) });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    keep: (key, kept) => void objects.set(key, kept),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
