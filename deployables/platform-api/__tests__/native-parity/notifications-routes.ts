import { CHASE_SETS_READ_AFTER_WRITE_HEADER, encodeFreshWriteReceipt } from "@chase-sets/http/responses";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { deliveries, delivery, notification, sent, stored as events } from "./notifications-fixtures";

type More = Omit<Ask, "path">;
type Feed = Readonly<{
  items: readonly Readonly<{ deliveryId: string; readAt: string | null }>[];
  count: number;
  unread: number;
}>;

/** Marks one notification as read, with its id as a browser writes it. */
const reading = ({ at }: Bench, deliveryId: string, caller: CallerName = "owner", more: More = {}) =>
  at(`/center/${encodeURIComponent(deliveryId)}/read`, caller, { method: "POST", ...more });
const preferring = ({ at }: Bench, key: string, body: unknown, more: More = {}) =>
  at(`/preferences/${key}`, "owner", { method: "POST", body, ...more });

export const callers = (bench: Bench) =>
  everyCaller(bench, "accounts.view", [
    ["GET", "/center", 200],
    ["GET", "/center/unread-count", 200],
    ["POST", `/center/${encodeURIComponent(deliveries.missing)}/read`, 200],
    ["POST", "/center/read-all", 200],
    ["GET", "/preferences", 200],
    ["POST", "/preferences/email", 200, { body: { enabled: true } }],
  ]);

export async function reads({ compare, at }: Bench) {
  const [all, unread] = [sent + 1, sent + 1 - Math.floor(sent / 4)];
  for (const [query, count] of [
    ["", 25],
    ["?limit=5", 5],
    ["?limit=100", 100],
    ["?limit=1000", 100],
    ["?limit=Infinity", 100],
    ["?limit=0", 1],
    ["?limit=-1", 1],
    ["?limit=-Infinity", 1],
    ["?limit=2.9", 2],
    ["?limit=", 1],
    ["?limit=%20+7", 7],
    ["?limit=1e1", 10],
    ["?limit=0x10", 16],
    ["?limit=5&limit=7", 5],
    ["?offset=5", 25],
    ["?offset=3.9&limit=4", 4],
    ["?offset=-5&limit=3", 3],
    ["?offset=&limit=3", 3],
    [`?offset=${all - 2}`, 2],
    [`?offset=${all}`, 0],
    ["?offset=1e3", 0],
    ["?offset=9223372036854774784", 0],
    ["?includeRead=false", 25],
    [`?includeRead=false&limit=100&offset=${unread - 40}`, 40],
    ["?includeRead=False&limit=100", 100],
    ["?includeRead&limit=100", 100],
    ["?unknown=1&=2&&", 25],
  ] as const) {
    const { native } = await compare.same(`the feed ${query}`, 200, at(`/center${query}`, "owner"));
    const feed = native.json<Feed>();
    const told = [feed.items.length, feed.count, feed.unread].join();
    compare.note(`the feed ${query}`, told === [count, count, unread].join() ? null : `has ${told}`);
  }
  for (const caller of ["owner", "viewer", "stranger", "recovery", "agent"] as const)
    for (const path of ["/center?limit=3", "/center/unread-count", "/preferences"])
      await compare.same(`${path} of ${caller}`, 200, at(path, caller));
}

export async function marking(bench: Bench) {
  const { compare, at } = bench;
  const unread = async (name: string, status: number, ask: Ask, expected: number, door?: "back") => {
    const { native } = await compare.same(name, status, ask, { door });
    const { feed } = native.json<Readonly<{ feed: Feed }>>();
    compare.note(name, feed.unread === expected ? null : `left ${feed.unread} unread, not ${expected}`);
  };
  let left = sent + 1 - Math.floor(sent / 4);
  await unread("one is read", 200, reading(bench, delivery(130)), (left -= 1));
  await unread("the same one again", 200, reading(bench, delivery(130)), left);
  await unread("the same one at the other host", 200, reading(bench, delivery(130)), left, "back");
  await unread("another at the other host", 200, reading(bench, delivery(129)), (left -= 1), "back");
  await unread("that one again", 200, reading(bench, delivery(129)), left);
  await unread("one with an odd id", 200, reading(bench, deliveries.odd), (left -= 1));
  await unread("one that is not among the newest", 200, reading(bench, delivery(3)), (left -= 1));
  await unread("one read long ago", 200, reading(bench, delivery(128)), left);

  for (const [name, deliveryId] of [
    ["another account's", deliveries.stranger],
    ["a member's", deliveries.member],
    ["one nobody has", deliveries.missing],
    ["one in capitals", delivery(126).toUpperCase()],
    ["one with a space after it", `${delivery(126)} `],
  ] as const)
    await unread(name, 200, reading(bench, deliveryId), left);
  await unread("by a viewer", 200, reading(bench, delivery(126), "viewer"), (left -= 1));
  await unread("by an agent", 200, reading(bench, delivery(125), "agent"), (left -= 1));
  await unread("with a body", 200, reading(bench, delivery(123), "owner", { body: { readAt: null } }), (left -= 1));
  await unread("with half a body", 200, reading(bench, delivery(122), "owner", { body: "{" }), (left -= 1));
  await unread("a stranger's own", 200, reading(bench, deliveries.stranger, "stranger"), 0);

  await compare.same("what is left", 200, at("/center/unread-count", "owner"));
  const readAll = at("/center/read-all", "owner", { method: "POST" });
  await unread("all are read", 200, readAll, 0);
  await unread("all are read again", 200, readAll, 0);
  await unread("all are read by who has none", 200, at("/center/read-all", "recovery", { method: "POST" }), 0);
  await compare.same("nothing is left", 200, at("/center?includeRead=false", "owner"));
}

export async function preferences(bench: Bench) {
  const { compare, at } = bench;
  const same = async (name: string, status: number, key: string, body: unknown, more?: More) => {
    await compare.same(name, status, preferring(bench, key, body, more));
    await compare.same(`the settings after ${name}`, 200, at("/preferences", "owner"));
  };
  for (const key of ["web", "email", "product-alerts"])
    for (const enabled of [true, true, false, false]) await same(`${key} is ${enabled}`, 200, key, { enabled });
  for (const [name, body] of [
    ["one more key", { enabled: true, key: "email" }],
    ["the last of two", '{"enabled":true,"enabled":false}'],
    ["a byte order mark", '\ufeff{"enabled":true}'],
    ["space around it", ' \r\n\t{"enabled":false}\n'],
    ["a byte elsewhere that is not UTF-8", Buffer.from([...Buffer.from('{"enabled":true,"key":"'), 0xff, 0x22, 0x7d])],
  ] as const)
    await same(`a body with ${name}`, 200, "product-alerts", body);
  await same("it is on before the bodies that say nothing", 200, "web", { enabled: true });
  for (const value of [1, 0, -0, 0.1, "true", "false", "", " ", "\u0000", null, {}, [], [0]])
    await same(`${JSON.stringify(value)} for a truth`, 400, "web", { enabled: value });
  for (const [name, body] of [
    ["nothing said", {}],
    ["another key", { Enabled: true }],
    ["null", "null"],
    ["a list", [{ enabled: true }]],
    ["a text", '"enabled"'],
    ["a number", "1"],
    ["a truth", "true"],
    ["a prototype", '{"__proto__":{"enabled":true}}'],
  ] as const)
    await same(`a body with ${name}`, 400, "web", body);
  for (const body of ["", " ", "{", '{"enabled":fa', '{"enabled":false', '{"enabled":false,}', '{"enabled":false}{}'])
    await same(`${JSON.stringify(body)} is no JSON`, 400, "web", body);
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "nonsense"])
    await same(`a body as ${type}`, 200, "email", '{"enabled":true}', { headers: { "content-type": type } });
  for (const key of ["sms", "Web", "web%20", "web%2Femail", "product_alerts", "constructor"]) {
    await same(`no such setting: ${key}`, 400, key, { enabled: true });
    await same(`no such setting: ${key}, and half a body`, 400, key, "{");
  }
  await compare.same("a viewer's setting", 200, {
    ...at("/preferences/web", "viewer", { method: "POST", body: { enabled: false } }),
  });
  await compare.same("a setting at the other host", 200, preferring(bench, "web", { enabled: true }), { door: "back" });
  await compare.same("the settings at last", 200, at("/preferences", "owner"));
}

const projection = "notifications-source-facts-outbox-projection";
const checkpoints = {
  ordering: `${projection}:ordering:v1`,
  fulfillment: `${projection}:fulfillment:v2`,
  payments: "notifications-payment-dispute-outbox-projection:payments:v1",
} as const;
type Source = keyof typeof checkpoints;

/** A read that names what another context has just stored waits for the outbox projections. */
export async function readAfterWrite(bench: Bench) {
  const { compare, at, databases } = bench;
  const everywhere = async (sql: string, values: readonly unknown[]) => {
    for (const side of sides) await databases.on(side, "notifications").query(sql, [...values]);
  };
  /** How far the projection of a source has come, and how far that is known to have been kept. */
  const applied = async (source: Source, position: number, kept = position) => {
    await everywhere(
      `INSERT INTO event_subscription_checkpoints
          (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at)
        VALUES ($1, $2, $3, $4, $5, now())
        ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
      [checkpoints[source], checkpoints[source].split(":")[0], source, Number(checkpoints[source].slice(-1)), position],
    );
    await everywhere(
      `INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at)
        VALUES ('subscription', $1, $2, now())
        ON CONFLICT (projection_kind, projection_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
      [checkpoints[source], kept],
    );
  };
  const after = (path: string, sources: Readonly<Record<string, number>>, more: More = {}) =>
    at(path, "owner", {
      ...more,
      headers: {
        [CHASE_SETS_READ_AFTER_WRITE_HEADER]: encodeFreshWriteReceipt({
          observedAtMs: Date.now(),
          sources: Object.entries(sources).map(([sourceContextName, position]) => ({
            sourceContextName,
            maxGlobalPosition: String(position),
            eventIds: [],
          })),
        }),
      },
    });
  const paths = ["/center", "/center/unread-count", "/preferences"];

  for (const path of paths) await compare.same(`${path} before it began`, 503, after(path, { ordering: events }));
  await compare.same("HEAD before it began", 503, after("/center", { ordering: events }, { method: "HEAD" }));
  await compare.same("a write waits for nothing", 200, {
    ...after("/center/read-all", { ordering: events }, { method: "POST" }),
  });
  await applied("ordering", events - 1);
  await compare.same("one event behind", 503, after("/center", { ordering: events }));
  await compare.same("up to the event before", 200, after("/center", { ordering: events - 1 }));
  await applied("ordering", events);
  for (const path of paths) await compare.same(`${path} when it is there`, 200, after(path, { ordering: events }));
  await compare.same("the other source is behind", 503, after("/center", { ordering: events, fulfillment: 1 }));
  await applied("fulfillment", 1);
  await compare.same("both are there", 200, after("/center", { ordering: events, fulfillment: 1 }));
  await compare.same("a dispute nobody was told of", 503, after("/center", { payments: events }));
  await applied("payments", events);
  await compare.same("a dispute that was told", 200, after("/center", { payments: events }));
  await compare.same("a source it does not follow", 200, after("/center", { identity: events }));
  await applied("ordering", events, events - 1);
  await compare.same("a checkpoint that outlived its rows", 503, after("/center", { ordering: 1 }));
  await applied("ordering", events - 1);
  await everywhere(
    `INSERT INTO event_projection_blocked_streams (projection_key, stream_id, first_blocked_global_position,
        first_blocked_stream_version, last_seen_global_position, state, updated_at)
      VALUES ($1, 'ordering.parity', $2, 1, $2, 'blocked', now())`,
    [checkpoints.ordering, events],
  );
  await compare.same("a stream it cannot apply", 503, after("/center", { ordering: events }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  for (const [name, status, ask] of [
    ["an email provider's call", 200, { path: "/api/notifications/provider/email/webhooks", body: { id: 1 } }],
    [
      "a messaging provider's call",
      200,
      {
        path: "/api/notifications/provider/mobile-messaging/webhooks",
        body: "MessageSid=1",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      },
    ],
    ["a provider's path, only looked at", 404, { path: "/api/notifications/provider/email/webhooks" }],
    ["no such path", 404, at("/nothing", "owner")],
    ["a method the path does not have", 404, at("/center", "owner", { method: "POST", body: {} })],
    [
      "an id with an escape it does not need",
      200,
      {
        ...reading(bench, delivery(1)),
        path: reading(bench, delivery(1)).path.replace("/notification-", "/%6Eotification-"),
      },
    ],
    [
      "an id without an escape it needs",
      200,
      {
        ...reading(bench, delivery(2)),
        path: `/api/notifications/center/${delivery(2).replaceAll("%", "%25")}/read`,
      },
    ],
    ["a path with a slash at its end", 404, at("/center/", "owner")],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await compare.same("before it was handed back", 200, preferring(bench, "email", { enabled: false }));
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "POST /api/notifications/preferences/{key}" });
  await compare.same("handed back", 200, preferring(bench, "email", { enabled: true }), relay);
  await compare.same("not handed back", 200, at("/preferences", "owner"));
  await bench.restart();
}

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [name, sql] of Object.entries({
    notifications: "SELECT to_jsonb(row)::text AS row FROM web_notifications row ORDER BY notification_id",
    preferences:
      "SELECT to_jsonb(row)::text AS row FROM notification_preferences row ORDER BY account_id, preference_key",
  })) {
    const rows = await compare.rows(name, (side) => databases.on(side, "notifications"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/notifications/center/{deliveryId}/read"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once. Only what must hold afterwards is compared. */
export async function races(bench: Bench) {
  const { compare, at, databases } = bench;
  const native = databases.on("native", "notifications");
  const many = Array.from({ length: 12 }, (_, n) => n);

  await insert(native, "web_notifications", notification(700, { account_id: accounts.stranger }));
  const marks = await atOnce(
    bench,
    "one is read many times",
    [200],
    many.map(() => reading(bench, delivery(700), "stranger")),
  );
  const times = marks.map((answer) => {
    const { items } = answer.json<Readonly<{ feed: Feed }>>().feed;
    return items.find(({ deliveryId }) => deliveryId === delivery(700))?.readAt;
  });
  const [first] = times;
  compare.note("one is read many times", first && times.every((time) => time === first) ? null : times.join());

  await atOnce(
    bench,
    "one setting many times",
    [200],
    many.map((n) => preferring(bench, "web", { enabled: n % 3 === 0 })),
  );
  const rows = await native.query<{ enabled: boolean }>(
    "SELECT enabled FROM notification_preferences WHERE account_id = $1 AND preference_key = 'web'",
    [accounts.owner],
  );
  compare.note("one setting many times", rows.rows.length === 1 ? null : `${rows.rows.length} rows`);
  for (const door of ["front", "back"] as const) {
    const answer = await compare.alone("the setting after all", "native", at("/preferences", "owner"), door, 200);
    const { items } = answer.json<Readonly<{ items: readonly Readonly<{ key: string; enabled: boolean }>[] }>>();
    const told = items.find(({ key }) => key === "web")?.enabled;
    compare.note(`the setting at the ${door}`, told === rows.rows[0]?.enabled ? null : `is ${told}`);
  }
}
