import { accounts } from "./callers";
import { connections, named, print, toMillisecond, type Row } from "./channels-words";
import { ago, day, hour, minute } from "./times";

const { selling, ebay, gone, resting, quiet, ofStranger } = connections;

export const reason = (reasonCode: string, change: Row = {}) => ({
  reasonCode,
  generation: 1,
  fingerprint: print(reasonCode),
  state: "failing",
  consecutiveFailures: 3,
  trailingFailures: 0,
  opening: { sourceWorkId: print("work"), sourceAttempt: 1, occurredAt: toMillisecond(day) },
  lastOccurredAt: toMillisecond(hour).replace("Z", "+00:00"),
  ...change,
});
/** One of a connector that is not heard of, which names the pairing it was seen by. */
const silent = {
  ...reason("connector-liveness", { fingerprint: "pairing-1" }),
  opening: {
    sourceWorkId: JSON.stringify(["connector-liveness", named(selling), "pairing-1", 4, print("policy")]),
    sourceAttempt: 1,
    occurredAt: "2026-12-01T10:00:00Z",
  },
};
const health = (connection: number, state: string, reasons: readonly Row[], change: Row = {}) => ({
  connection_id: named(connection),
  account_id: accounts.owner,
  policy_revision: print("policy"),
  evaluation_generation: 5,
  state,
  reasons,
  observed_at: toMillisecond(minute),
  ...change,
});
const asked = (connection: number, reasonCode: string, change: Row = {}) => ({
  connection_id: named(connection),
  account_id: accounts.owner,
  reason_code: reasonCode,
  reason_generation: 1,
  fingerprint: print(reasonCode),
  opened_at: ago(day),
  resolved_at: ago(hour),
  resolution_reason: "handled-on-channel",
  ...change,
});

let sequence = 0;
const operation = (kind: "export" | "pull", connection: number, change: Row) => {
  sequence += 1;
  const own = String(sequence).padStart(40, "0");
  const names =
    kind === "export"
      ? { operation_id: `cxp_${own}`, export_id: `cxpl_${own}`, operation_kind: "tcgplayer-live-export" }
      : { operation_id: `cop_${own}`, pull_id: `copl_${own}`, operation_kind: "tcgplayer-order-pull" };
  return {
    ...names,
    connection_id: named(connection),
    schedule_generation: sequence,
    payload: {},
    payload_digest: print("payload"),
    status: "pending",
    revision: 1,
    enqueued_at: ago(day),
    ...change,
  };
};
const lost = (kind: string, reason: string, after: number) => ({
  status: "failed",
  outcome: { kind, reason },
  terminal_at: ago(after),
});
const done = (kind: string, after: number) => ({ status: "succeeded", outcome: { kind }, terminal_at: ago(after) });
const sending = (after: number) => ({
  status: "in-flight",
  attempt_id: "try-1",
  claimant_kind: "connector",
  claim_owner_id: "connector",
  reservation_id: "reservation",
  claimed_until: ago(-minute),
  first_claimed_at: ago(after),
});
const synced = (connection: number, claimant: "manual" | "connector", state: string, change: Row = {}) => {
  sequence += 1;
  return {
    run_id: `run-${sequence}`,
    revision: 1,
    sequence,
    connection_id: named(connection),
    provider_key: "tcgplayer",
    reservation_id: `reservation-${sequence}`,
    claimant_kind: claimant,
    claimant_id: "claimant",
    lease_expires_at: ago(-hour),
    manual_claim_lease_policy_snapshot: claimant === "manual" ? {} : null,
    state,
    basis_snapshot_id: "snapshot-3",
    basis_snapshot_generation: 3,
    csv_header: [],
    member_count: 1,
    member_digest: print("members"),
    created_at: ago(2 * day),
    updated_at: ago(day - sequence),
    last_stream_version: 1,
    ...change,
  };
};
const byHand = [
  synced(selling, "manual", "application-unknown"),
  synced(selling, "manual", "composed"),
  synced(selling, "manual", "applied"),
  synced(resting, "manual", "application-unknown"),
  synced(quiet, "manual", "composed"),
];

/** How many orders of one connection wait for the seller: a page, and what is on a second one. */
export const waiting = [100, 4] as const;
const order = (n: number, reason: string, change: Row = {}) => ({
  account_id: accounts.owner,
  connection_id: named(ebay),
  order_reference: `12-${String(n).padStart(5, "0")}-é`,
  reason,
  generation: (n % 3) + 1,
  affected_lines: Array.from({ length: n % 4 }, (_, line) => ({ identity: String(line), detail: null })),
  opened_at: ago(n * minute),
  ...change,
});

export const rows: Readonly<Record<string, readonly Row[]>> = {
  channel_connection_health: [
    health(selling, "failing", [
      reason("credential"),
      reason("polling", { state: "degraded" }),
      reason("subscription", { state: "closed" }),
      reason("provider-rate", { generation: 2 }),
      reason("sale-follow-up"),
      silent,
    ]),
    health(ebay, "degraded", [reason("seller-setup", { state: "degraded" }), reason("drift")], { observed_at: null }),
    health(quiet, "healthy", []),
    health(ofStranger, "failing", [reason("credential")], { account_id: accounts.stranger }),
  ],
  channel_connection_attention: [
    asked(selling, "credential"),
    // Still to be answered, answered before it opened again, and answered when it was about something else.
    asked(selling, "polling", { resolved_at: null, resolution_reason: null }),
    asked(selling, "provider-rate"),
    asked(selling, "sale-follow-up", { fingerprint: print("another") }),
    asked(ebay, "seller-setup"),
  ],
  channel_live_export_operations: [
    operation("export", selling, done("live-export-succeeded", 3 * day)),
    operation("export", selling, lost("live-export-unknown", "parse-refused", 2 * hour)),
    operation("export", selling, lost("live-export-unknown", "session-lost", minute)),
    operation("export", selling, {}),
    operation("export", quiet, lost("live-export-unknown", "session-lost", day)),
    operation("export", quiet, sending(hour)),
    operation("export", gone, done("live-export-succeeded", hour)),
  ],
  channel_order_pull_operations: [
    operation("pull", selling, lost("order-pull-unknown", "completeness-unproven", hour)),
    operation("pull", quiet, lost("order-pull-unknown", "recovery-content-changed", hour)),
    operation("pull", quiet, {}),
  ],
  channel_sync_runs: [
    ...byHand,
    synced(selling, "connector", "application-unknown"),
    synced(quiet, "connector", "application-unknown"),
    synced(quiet, "connector", "applied"),
    synced(gone, "connector", "claimed"),
  ],
  channels_manual_sync_clamp_status: [
    {
      run_id: byHand[1]!.run_id,
      connection_id: named(selling),
      account_id: accounts.owner,
      run_revision: 1,
      state: "recovery",
      requested_listing_count: 3,
      affected_listing_count: 2,
      updated_at: ago(minute),
    },
  ],
  channel_order_attention: [
    ...Array.from({ length: waiting[0] + waiting[1] - 1 }, (_, n) => order(n, "ebay-order-cancelled")),
    order(7, "channel-order-unmapped"),
    order(8, "channel-order-unmapped", { resolved_at: ago(hour) }),
  ],
};
