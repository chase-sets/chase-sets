import {
  createFilesystemObjectStorage,
  createS3ObjectStorage,
  createFilesystemPrivateObjectStore,
  createS3PrivateObjectStore,
  type S3ObjectStorageOptions,
} from "@chase-sets/object-storage";
import { S3Client } from "@aws-sdk/client-s3";
import { getObservabilityRuntime } from "@chase-sets/observability";
import {
  openSupportEvidenceCanonicalizer,
  createSupportEvidenceCanonicalizationQueue,
} from "@chase-sets/platform-operations/server";

import type { PlatformApiBootstrapConfig } from "./config";
import { createImageWorkBudget } from "./image-work-budget";

export function createPlatformBootstrapStoragePorts(
  config: Pick<PlatformApiBootstrapConfig, "catalogAssetStorage" | "listingPhotoStorage">,
) {
  return {
    catalogAssetStorage:
      config.catalogAssetStorage.kind === "s3"
        ? createS3ObjectStorage(config.catalogAssetStorage)
        : createFilesystemObjectStorage(config.catalogAssetStorage),
    listingPhotoStorage:
      config.listingPhotoStorage.kind === "s3"
        ? createS3ObjectStorage(config.listingPhotoStorage)
        : createFilesystemObjectStorage(config.listingPhotoStorage),
    returnIntakeEvidenceStorage:
      config.listingPhotoStorage.kind === "s3"
        ? createS3ObjectStorage({
            ...config.listingPhotoStorage,
            publicBaseUrl: "private://return-intake-evidence",
          })
        : createFilesystemObjectStorage({
            rootDir: `${config.listingPhotoStorage.rootDir}/private-return-intake`,
            publicBaseUrl: "private://return-intake-evidence",
          }),
    supportEvidenceAttachmentStorage: createSupportEvidenceAttachmentStorage(config.listingPhotoStorage),
  };
}

// A listing photo keeps its place in the photo line, and a download its turn, until storage answers. Well inside the
// 120 seconds the pages wait for an upload, and enough for one photo's files on a slow connection.
const LISTING_PHOTO_STORAGE_CALL_TIMEOUT_MS = 30_000;

/** The API's listing photo storage. Only its calls are limited; the other stores keep the client's behavior. */
export function createListingPhotoStorage(config: PlatformApiBootstrapConfig["listingPhotoStorage"]) {
  return config.kind === "s3"
    ? createS3ObjectStorage({ ...config, callTimeoutMs: LISTING_PHOTO_STORAGE_CALL_TIMEOUT_MS })
    : createFilesystemObjectStorage(config);
}

export function createSupportEvidenceAttachmentStorage(config: PlatformApiBootstrapConfig["listingPhotoStorage"]) {
  if (config.kind === "filesystem")
    return createFilesystemPrivateObjectStore({ rootDir: `${config.rootDir}-private-support-evidence` });
  return createS3PrivateObjectStore({ bucket: config.bucket, client: privateStoreClient(config) });
}

function privateStoreClient(config: S3ObjectStorageOptions) {
  return (
    config.client ??
    new S3Client({
      ...config.clientConfig,
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      ...(config.accessKeyId && config.secretAccessKey
        ? { credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } }
        : {}),
    })
  );
}

export async function openPlatformSupportEvidenceCanonicalizer(
  productionLike: boolean,
  imageWork: ReturnType<typeof createImageWorkBudget>["evidenceRedraw"] = createImageWorkBudget().evidenceRedraw,
) {
  const canonicalizer = await openSupportEvidenceCanonicalizer({ productionLike });
  if (productionLike && canonicalizer.status !== "certified") {
    getObservabilityRuntime().logger.warn("Support evidence canonicalizer is unavailable.", {
      status: canonicalizer.status,
      fingerprint: canonicalizer.fingerprint,
    });
  }
  return createSupportEvidenceCanonicalizationQueue({
    canonicalize: (input) => imageWork(() => canonicalizer.canonicalize(input)),
  });
}
