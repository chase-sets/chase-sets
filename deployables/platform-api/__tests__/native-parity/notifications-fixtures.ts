import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

/** How many notifications the owner has: more than a page holds. */
export const sent = 130;
/** How many events each source has. */
export const stored = 3;

/** The id of a notification about an order. It holds escapes of its own. */
export const delivery = (n: number) =>
  `notification-delivery:v1:${encodeURIComponent(`notifications:ordering:order_created:${id("ord", n)}`)}:web:1`;
export const deliveries = {
  odd: "notifications:odd/id \u00e9%",
  stranger: delivery(501),
  /** Sent to a member and to no account. */
  member: delivery(502),
  missing: delivery(599),
} as const;

const title = "Sold: Ancient Dragon";

export async function seedNotifications(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedFeed(api.pools.notifications);
    await seedPreferences(api.pools.notifications);
    for (const source of ["ordering", "fulfillment"] as const) await seedEvents(api.pools[source], source);
    return { callers, secrets: [...tokens, "Ancient Dragon", "order_created", "notifications:odd"] };
  } finally {
    await api.close();
  }
}

/** One row of a feed, as the web channel writes it. */
export const notification = (n: number, change: Readonly<Record<string, unknown>> = {}) => ({
  delivery_id: delivery(n),
  user_id: null,
  account_id: accounts.owner,
  message_type: "ordering.order_created",
  criticality: "transactional",
  title: `${title} ${n}`,
  body: `Pack order ${n}.`,
  action_href: `/account/sales/${id("ord", n)}`,
  correlation_id: id("ord", n),
  source_idempotency_key: `notifications:ordering:order_created:${id("ord", n)}`,
  read_at: null,
  // Three at a time are of the same microsecond.
  created_at: `2026-12-01T00:${String(Math.floor(n / 3) % 60).padStart(2, "0")}:00.123456Z`,
  ...change,
});

async function seedFeed(notifications: PgTransactionalPool) {
  const send = (row: Readonly<Record<string, unknown>>) => insert(notifications, "web_notifications", row);
  for (let n = 1; n <= sent; n += 1)
    await send(
      notification(n, {
        ...(n % 4 === 0 ? { read_at: "2026-12-02T03:04:05.678901Z" } : {}),
        ...(n % 5 === 0 ? { action_href: null, user_id: id("usr", 1) } : {}),
      }),
    );
  await send(
    notification(500, {
      delivery_id: deliveries.odd,
      message_type: "customer-feedback.case_attention",
      criticality: "critical",
      title: `${title} \u201cR\u00fanir\u201d \u{1f409} <b>&amp;</b> \\ "\t`,
      body: "",
      action_href: "",
      created_at: "2026-12-03T00:00:00Z",
    }),
  );
  await send(notification(501, { account_id: accounts.stranger }));
  await send(notification(502, { account_id: null, user_id: id("usr", 1) }));
}

async function seedPreferences(notifications: PgTransactionalPool) {
  for (const [account, key, enabled] of [
    [accounts.owner, "web", false],
    [accounts.owner, "email", true],
    // No route knows this one any more.
    [accounts.owner, "sms", true],
    [accounts.recovery, "product-alerts", false],
  ] as const)
    await insert(notifications, "notification_preferences", {
      account_id: account,
      preference_key: key,
      enabled,
      updated_at: "2026-12-01T00:00:00.000Z",
    });
}

/** Events for a read to wait for. */
async function seedEvents(pool: PgTransactionalPool, source: string) {
  await createPostgresEventStore({ pool }).appendToStream({
    streamId: `${source}.parity-${id("ord", 1)}`,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: Array.from({ length: stored }, (_, n) => ({ eventType: `${source}.parity.noted`, payload: { n } })),
  });
}
