import type { Subject } from "./bench";
import { seedPlatformControl } from "./platform-control-fixtures";

export const platformControl: Subject = {
  context: "platform-operations",
  control: "platform-control",
  prefix: "platform/projections",
  others: [],
  grants: {
    "platform-operations": [
      "SELECT, INSERT, UPDATE ON platform_projection_operations",
      "INSERT ON platform_projection_operation_events",
      `SELECT ON platform_control_leases, platform_projection_checkpoint_readiness,
        platform_projection_checkpoint_waiters, platform_projection_wake_intents,
        platform_projection_wake_relay_cursors, platform_worker_heartbeats`,
    ],
  },
  seed: seedPlatformControl,
};
