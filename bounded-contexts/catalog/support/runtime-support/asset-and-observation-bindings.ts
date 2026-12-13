import { createFilesystemObjectStorage, createS3ObjectStorage, type ObjectStorage } from "@chase-sets/object-storage";
import {
  recordCatalogControlPlaneEvent,
  recordCatalogIntegrationJob,
  recordCatalogIntegrationOptionQuery,
} from "@chase-sets/observability";
import type { PlatformCatalogAssetStorageConfig } from "@chase-sets/platform-runtime/config-schema";
import type { SourceObservationTelemetry } from "../../features/source-observations/api/catalog-integration-observability";

export function createCatalogAssetStorage(storageConfig: PlatformCatalogAssetStorageConfig): ObjectStorage {
  return storageConfig.kind === "s3"
    ? createS3ObjectStorage(storageConfig)
    : createFilesystemObjectStorage(storageConfig);
}

export function createSourceObservationTelemetry(): SourceObservationTelemetry {
  return {
    recordProviderOptionQuery: recordCatalogIntegrationOptionQuery,
    recordIntegrationJob: (event) => recordCatalogIntegrationJob({ ...event, operation: "integration-job" }),
    recordBulkReviewWorkUnit: (event) => recordCatalogIntegrationJob({ ...event, operation: "bulk-review-work-unit" }),
    recordControlPlaneEvent: recordCatalogControlPlaneEvent,
  };
}
