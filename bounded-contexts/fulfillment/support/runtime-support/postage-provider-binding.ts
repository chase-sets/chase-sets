import { createEasyPostPostageLabelProvider } from "@chase-sets/easypost-postage";
import { createSandboxPostageLabelProvider } from "@chase-sets/postage-labels/test-support";
import type { PlatformPostageConfig } from "@chase-sets/platform-runtime/config-schema";

export function createPostageLabelProvider(config: PlatformPostageConfig) {
  return config.kind === "easypost"
    ? createEasyPostPostageLabelProvider({
        apiKey: config.apiKey,
        apiBaseUrl: config.apiBaseUrl,
        mode: config.mode,
      })
    : createSandboxPostageLabelProvider();
}
