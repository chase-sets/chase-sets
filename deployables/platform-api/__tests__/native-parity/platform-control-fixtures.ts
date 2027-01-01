import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

const day = (n: number, time = "08:00:00.123456") => `2026-11-${String(n).padStart(2, "0")}T${time}Z`;
const operationId = (n: number) => `projection-operation_00000000-0000-1000-8000-${String(n).padStart(12, "0")}`;

/** One that waits, and one that runs. */
export const waiting = operationId(1);
export const running = operationId(2);
export const succeeded = operationId(3);

/** What a caller may not be told: it is in the rows beside what the answer does tell. */
const unsaid = "what no answer tells";

const operation = (n: number, state: string, more: Readonly<Record<string, unknown>> = {}) => ({
  operation_id: operationId(n),
  operation_kind: "rebuild-projection-group",
  state,
  context_name: "catalog",
  projection_name: "catalog-item-projection",
  requested_by_user_id: id("usr", 9),
  requested_by_account_id: accounts.platform,
  progress: { message: "Seeded." },
  requested_at: day(n),
  updated_at: day(n, "09:00:00"),
  next_eligible_at: day(n),
  ...more,
});

const operations = [
  operation(1, "queued", { projection_name: "waiting-projection" }),
  operation(2, "running", {
    operation_kind: "retry-blocked-stream",
    projection_name: null,
    projection_key: "catalog.running-projection:catalog:v1",
    stream_id: "catalog.item-1",
    claim_owner_id: "worker-1",
    claim_fencing_token: "9007199254740993",
    claimed_until: "2036-01-01T00:00:00Z",
    attempt_count: 2,
    started_at: day(2, "08:30:00.5"),
  }),
  operation(3, "succeeded", {
    operation_kind: "rebuild-context",
    projection_name: null,
    result: { rebuilt: 3, ratio: 1.5, list: [null, true] },
    started_at: day(3, "08:00:01"),
    completed_at: day(3, "08:00:02.2345"),
  }),
  operation(4, "failed", {
    error: { message: "It broke.", code: "attempts_exhausted" },
    attempt_count: 5,
    started_at: day(4, "08:00:01"),
    completed_at: day(4, "08:01:00"),
  }),
  operation(5, "cancelled", {
    context_name: "ordering",
    requested_by_user_id: null,
    requested_by_account_id: null,
    error: { code: "cancel_requested", requestedByUserId: null },
    completed_at: day(5, "08:01:00"),
  }),
  operation(6, "cancel_requested", { context_name: "ordering", started_at: day(6, "08:00:01") }),
  // Stored as a text, which both hosts read.
  operation(7, "succeeded", {
    context_name: "ordering",
    started_at: day(7, "08:00:01"),
    completed_at: day(7, "08:00:01.5"),
  }),
];

const intent = (n: number, state: string, more: Readonly<Record<string, unknown>> = {}) => ({
  wake_intent_id: `intent-${n}`,
  coalescing_key: `key-${n}`,
  source_context_name: "catalog",
  target_context_name: "discovery",
  projection_name: "discovery-search-item-projection",
  checkpoint_key: "discovery-search-item-projection:catalog:v5",
  required_position: n,
  priority_lane: "hot",
  origin: "relay",
  metadata: { note: unsaid },
  last_error: { message: unsaid },
  state,
  created_at: day(n),
  next_eligible_at: day(n),
  expires_at: day(n, "10:00:00"),
  ...more,
});

const waiter = (n: number, more: Readonly<Record<string, unknown>> = {}) => ({
  waiter_id: `waiter-${n}`,
  checkpoint_key: "discovery-search-item-projection:catalog:v5",
  source_context_name: "catalog",
  target_context_name: "discovery",
  projection_name: "discovery-search-item-projection",
  required_position: n,
  origin: "api-wait",
  metadata: { note: unsaid },
  created_at: day(n),
  expires_at: "2036-01-01T00:00:00Z",
  ...more,
});

const cursor = (source: string, position: string, metadata: unknown) => ({
  source_context_name: source,
  last_fanout_position: position,
  last_required_cursor: source === "catalog" ? `catalog:${position}` : null,
  owner_id: "relay-1",
  fencing_token: "7",
  metadata,
  updated_at: day(8),
});

export const relayLease = "projection-wake-relay:active";

/** Workers by how long ago each was last seen. */
export async function seen(db: PgQueryable, at: number) {
  await db.query("TRUNCATE platform_worker_heartbeats");
  const [second, minute] = [1_000, 60_000];
  const wakes = (runnerCount: unknown, more = {}) => ({
    note: unsaid,
    runnerGroups: { wakes: { runnerCount, ...more } },
  });
  const consumedEventTypes = Array.from({ length: 600 }, (_, n) => `some-context.some-aggregate.changed-${n}`);
  const workers: readonly (readonly [name: string, ago: number, metadata: unknown])[] = [
    ["active", 5 * second, wakes(4, { maxConcurrentRunners: 2 })],
    ["active-without-wakes", 6 * second, { runnerGroups: { polls: { runnerCount: 1 } } }],
    ["active-with-a-list", 7 * second, { runnerGroups: [] }],
    ["stale", 4 * minute, wakes(1.5)],
    ["stale-with-a-text", 5 * minute, wakes("4", { maxConcurrentRunners: null })],
    ["expired", 20 * minute, wakes(3)],
    // Said as no object, so there is no member to leave out.
    ["expired-with-a-list", 21 * minute, ["consumedEventTypes"]],
    ["expired-with-only-a-text", 22 * minute, JSON.stringify("consumedEventTypes")],
    ["long-gone", 8 * 24 * 60 * minute, wakes(3)],
    // More than the hundred that are told of, each with as much as a real one says.
    ...Array.from(
      { length: 110 },
      (_, n) => [`gone-${n}`, (60 + n) * minute, { ...wakes(n), consumedEventTypes }] as const,
    ),
    // Seen at one moment, so only their names order them.
    ["same-a", 30 * minute, wakes(1)],
    ["same-b", 30 * minute, wakes(2)],
  ];
  for (const [name, ago, metadata] of workers)
    await insert(db, "platform_worker_heartbeats", {
      worker_id: name,
      worker_kind: "platform-worker",
      metadata,
      started_at: day(1),
      heartbeat_at: new Date(at - ago).toISOString(),
    });
}

export async function seedPlatformControl(urls: ContextUrls): Promise<Fixture> {
  const { pools, close } = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
    const db = pools["platform-operations"]!;
    await bootstrapPlatformControlPlane(db);
    for (const row of operations) await insert(db, "platform_projection_operations", row);
    await db.query(
      'UPDATE platform_projection_operations SET progress = to_jsonb(\'{"message": "As a text."}\'::text) WHERE operation_id = $1',
      [operationId(7)],
    );
    for (const row of [
      intent(1, "queued"),
      intent(2, "queued", { attempt_count: 3 }),
      intent(3, "queued", { priority_lane: "bulk", origin: "operator" }),
      intent(4, "claimed", { claimed_until: "2036-01-01T00:00:00Z" }),
      intent(5, "claimed", { claimed_until: day(5) }),
      intent(6, "failed"),
      intent(7, "failed"),
      intent(8, "expired"),
      intent(9, "completed"),
    ])
      await insert(db, "platform_projection_wake_intents", row);
    for (const row of [
      waiter(1),
      waiter(2, { origin: "operator" }),
      waiter(3, { expires_at: day(3, "09:00:00") }),
      waiter(4, { satisfied_at: day(4) }),
    ])
      await insert(db, "platform_projection_checkpoint_waiters", row);
    for (const [n, expires_at] of [[1, day(2)] as const, [2, "2036-01-01T00:00:00Z"] as const])
      await insert(db, "platform_projection_checkpoint_readiness", {
        checkpoint_key: `ready-${n}`,
        source_context_name: "catalog",
        target_context_name: "discovery",
        projection_name: "discovery-search-item-projection",
        ready_position: n,
        metadata: { note: unsaid },
        recorded_at: day(n),
        expires_at,
      });
    for (const row of [
      cursor("catalog", "9007199254740993", {
        projectionInterestIndexVersion: "v3",
        reason: "notify",
        streamCategory: "catalog.item",
        note: unsaid,
      }),
      cursor("checkout", "12", { projectionInterestIndexVersion: 3, reason: { note: unsaid }, streamCategory: true }),
      cursor("ordering", "0", {}),
    ])
      await insert(db, "platform_projection_wake_relay_cursors", row);
    await insert(db, "platform_control_leases", {
      lease_name: relayLease,
      owner_id: "relay-1",
      fencing_token: "9007199254740993",
      expires_at: "2036-01-01T00:00:00Z",
      metadata: { note: unsaid },
      acquired_at: day(1),
      renewed_at: day(2),
    });
    await seen(db, Date.now());
    return { callers, secrets: [...tokens, unsaid] };
  } finally {
    await close();
  }
}
