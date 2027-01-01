import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createS3ObjectStorage } from "@chase-sets/object-storage";
import { createSupportEvidenceAttachmentStorage } from "../../src/bootstrap-storage";
import type { Side } from "./databases";

/** What a bucket keeps under a key. One that has another status than 200 is refused with it. */
export type Kept = Readonly<{ body: Buffer | string; type?: string; status?: number }>;
/** What either API put there itself: who did, and all a reader would be told of it. */
export type Made = Readonly<{ by: Side; key: string; about: string }>;
/**
 * Decides on a picture before it is kept, and refuses it with `false`. It is `lost` when it is kept and nobody is told,
 * and when this fails nobody is told and it is not.
 */
export type Before = (by: Side, key: string) => Promise<boolean | "lost" | void>;
export type Pictures = Readonly<{
  keep: (key: string, kept: Kept) => void;
  /** Everything the two APIs keep there now. */
  made: () => readonly Made[];
  /** Asks this before every picture from now on, or nothing. */
  before: (step?: Before) => void;
  close: () => Promise<void>;
}>;

const bucket = "parity-pictures";
/** Where the API that stands alone keeps what has the same name on both sides. */
const aside = "parity-pictures-aside";
export const asideKey = (key: string) => `${aside}/${key}`;
const region = "us-east-1";
/** Who asks. The keys are nobody's. */
const typescript = { accessKeyId: "TYPESCRIPT", secretAccessKey: "offline" };
const native = { accessKeyId: "NATIVE", secretAccessKey: "offline" };
const known = { typescript, native } as const;
/** Where the bucket is, once it was started. */
let endpoint = "http://127.0.0.1:9";

/** The bucket as `main.ts` gives it to the TypeScript API. */
export const pictureStorage = (publicBaseUrl = "private://pictures") =>
  createS3ObjectStorage({
    bucket,
    region,
    endpoint,
    ...typescript,
    forcePathStyle: true,
    publicBaseUrl,
  });

/** Where either side keeps the pictures of support cases, as `main.ts` gives it to the TypeScript API. */
export const evidenceStorage = (side: Side) =>
  createSupportEvidenceAttachmentStorage({
    kind: "s3",
    bucket: side === "native" ? bucket : aside,
    region,
    endpoint,
    ...typescript,
    forcePathStyle: true,
    publicBaseUrl: "private://evidence",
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

const bodyOf = async (request: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

/** Stands in for the bucket on this machine. */
export async function startPictures(): Promise<Pictures> {
  const objects = new Map<string, Kept>();
  const made = new Map<string, Made>();
  let before: Before | undefined;
  /** What a request is answered, by whom it is from. */
  const answer = async (request: IncomingMessage): Promise<Kept> => {
    const given = await bodyOf(request);
    const { pathname, searchParams } = new URL(request.url ?? "/", endpoint);
    const path = decodeURIComponent(pathname);
    const { authorization: signed = "", ...headers } = request.headers;
    const by = (["typescript", "native"] as const).find((side) =>
      signed.includes(`Credential=${known[side].accessKeyId}/`),
    );
    const own = path.startsWith(`/${bucket}/`) ? path.slice(bucket.length + 2) : "";
    const key = own || (path.startsWith(`/${aside}/`) ? path.slice(1) : "");
    const refused = { status: 403, body: "" };
    if (!by) return refused;
    if (request.method === "GET") return objects.get(key) ?? { status: 404, body: "" };
    if (request.method === "PUT" && key) {
      const decided = await before?.(by, key);
      if (decided === false) return refused;
      const type = headers["content-type"];
      const hash = createHash("sha256").update(given).digest("hex");
      const about = [type, headers["cache-control"], headers["x-amz-acl"], given.length, hash].join(" | ");
      made.set(key, { by, key, about });
      objects.set(key, { body: given, type });
      if (decided === "lost") throw new Error("the answer is lost");
      return { body: "" };
    }
    if (request.method === "POST" && searchParams.has("delete")) {
      const keys = [...given.toString("utf8").matchAll(/<Key>([^<]+)<\/Key>/gu)].map(([, one]) => one!);
      for (const one of keys) {
        made.delete(one);
        objects.delete(one);
      }
      return { body: '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>', type: "application/xml" };
    }
    return refused;
  };
  const server = createServer((request, response) => {
    void answer(request).then(
      ({ status = 200, body, type }) => {
        const kind = status === 200 ? type : "application/xml";
        const said = status === 200 ? body : refusal(status === 404 ? "NoSuchKey" : "AccessDenied");
        response.writeHead(status, {
          "content-length": Buffer.byteLength(said),
          ...(kind ? { "content-type": kind } : {}),
        });
        response.end(said);
      },
      () => response.destroy(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    keep: (key, kept) => void objects.set(key, kept),
    made: () => [...made.values()],
    before: (step) => {
      before = step;
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
