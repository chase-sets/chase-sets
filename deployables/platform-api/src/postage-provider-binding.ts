import { createEasyPostPostageLabelProvider } from "@chase-sets/easypost-postage";
import type { PlatformPostageConfig } from "@chase-sets/platform-runtime/config-schema";
import { createSandboxPostageLabelProvider } from "./test-support/provider-gateways";

export function createPostageLabelProvider(config: PlatformPostageConfig) {
  return config.kind === "easypost"
    ? createEasyPostPostageLabelProvider({
        apiKey: config.apiKey,
        apiBaseUrl: config.apiBaseUrl,
        mode: config.mode,
      })
    : createSandboxPostageLabelProvider();
}
