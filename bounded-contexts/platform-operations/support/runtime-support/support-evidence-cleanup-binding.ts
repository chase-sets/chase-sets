import type {
  DeploymentEnvironment,
  PlatformCatalogAssetStorageConfig,
} from "@chase-sets/platform-runtime/config-schema";
import type { WorkerJobLogger } from "@chase-sets/platform-runtime/worker-jobs";
import {
  createFilesystemPrivateObjectStore,
  createS3PrivateObjectStoreFromOptions,
  type PrivateObjectStore,
} from "@chase-sets/object-storage";
import type { SupportEvidenceCleanupBinding } from "../../features/support-requests/api/attachment-cleanup";
import type { PlatformOperationsHostPorts } from "./services";

export function createSupportEvidenceCleanupHostPort(
  config: Readonly<{
    deploymentEnvironment: DeploymentEnvironment;
    supportEvidenceCleanupBinding: SupportEvidenceCleanupBinding;
    supportEvidenceStorage: PlatformCatalogAssetStorageConfig;
  }>,
  logger: Pick<WorkerJobLogger, "info">,
  createStore: (storage: PlatformCatalogAssetStorageConfig) => PrivateObjectStore = (storage) =>
    storage.kind === "s3"
      ? createS3PrivateObjectStoreFromOptions(storage)
      : createFilesystemPrivateObjectStore({ rootDir: `${storage.rootDir}-private-support-evidence` }),
): Required<Pick<PlatformOperationsHostPorts, "supportEvidenceCleanup">> {
  const binding = config.supportEvidenceCleanupBinding;
  const denial =
    binding.kind === "denied"
      ? binding.diagnostic
      : config.supportEvidenceStorage.kind === "filesystem" &&
          !["local", "dev", "test"].includes(config.deploymentEnvironment)
        ? "binding_storage_unshared"
        : null;
  if (denial || binding.kind !== "configured") {
    logger.info("Support evidence operation cleanup is not mounted.", {
      type: "platform-operations.support-evidence-cleanup-binding",
      reason: denial,
    });
    return { supportEvidenceCleanup: { kind: "not-mounted" } };
  }
  const store = createStore(config.supportEvidenceStorage);
  return {
    supportEvidenceCleanup: {
      kind: "available",
      binding,
      storage: {
        deleteKeys: (keys) => store.deleteKeys(keys),
        verifyPrivate: (key, expected) => store.verifyPrivate(key, expected),
      },
    },
  };
}
