import type { BcRetentionExemption } from "@chase-sets/bounded-context-module";

export const outboundWriteBackRetentionExemptions: readonly BcRetentionExemption[] = [
  {
    tableName: "channel_tracking_writeback_operations",
    owner: "channels",
    reason:
      "Connector write-back outcomes are durable seller-facing fulfillment evidence; terminal and unknown rows remain available for package history and replay fences.",
  },
];
