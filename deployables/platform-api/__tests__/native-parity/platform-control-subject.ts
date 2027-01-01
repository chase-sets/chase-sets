import type { Subject } from "./bench";
import { apiContextRegistry } from "../../src/context-registry";
import { seedPlatformControl } from "./platform-control-fixtures";

/** What tells how far the projections of a context are, and where its events end. */
const toTell = [
  `SELECT ON event_projection_blocked_streams, event_projection_group_generations, event_projection_group_revisions,
    event_projection_poison_events, event_projection_recovery_markers, event_subscription_applications,
    event_subscription_checkpoints`,
  "USAGE ON SEQUENCE event_store_events_global_position_seq",
];
const contexts = apiContextRegistry.map(({ contextName }) => contextName);

export const platformControl: Subject = {
  context: "platform-operations",
  control: "platform-control,platform-health",
  prefix: "platform/projections",
  others: contexts,
  grants: {
    ...Object.fromEntries(contexts.map((context) => [context, toTell])),
    "platform-operations": [
      ...toTell,
      "SELECT, INSERT, UPDATE ON platform_projection_operations",
      "SELECT, INSERT ON platform_projection_operation_events",
      "SELECT, INSERT, UPDATE, DELETE ON platform_realtime_stream_leases, platform_realtime_stream_counters",
      `SELECT ON platform_control_leases, platform_projection_checkpoint_readiness,
        platform_projection_checkpoint_waiters, platform_projection_wake_intents,
        platform_projection_status_snapshots, platform_projection_wake_relay_cursors, platform_runner_statuses,
        platform_worker_heartbeats`,
    ],
  },
  seed: seedPlatformControl,
};
