import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toJsonObject } from "@chase-sets/primitives/json";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import * as attention from "./channels-attention";
import * as earnings from "./channels-earnings";
import * as ebay from "./channels-ebay";
import * as listings from "./channels-listings";
import * as orders from "./channels-orders";
import { connections, credential, named, print, words, type Row } from "./channels-words";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour } from "./times";

/** Streams that tell of no connection, and one no projection has read. */
export const streams = {
  headless: 21,
  twice: 22,
  unknownKind: 23,
  another: 24,
  more: 25,
  onAfterTheEnd: 26,
  unread: 27,
  placeless: 28,
} as const;

type Event = readonly [kind: string, payload: Row];
const on = (connection: number, change: Row = {}) => ({ connectionId: named(connection), ...change });
/** Its time is told as it was written, whatever its zone. */
const madeAt = (n: number) => {
  const at = new Date(Date.parse("2026-06-01T12:00:00.000Z") + Math.floor(n / 2) * day);
  return n % 2 === 0 ? at.toISOString() : new Date(at.getTime() + 2 * hour).toISOString().replace("Z", "+02:00");
};
const binding = (n: number) => ({ storageLocationId: id("loc", n), revision: 0 });

const made = (n: number, change: Row = {}): Event => [
  "connected",
  on(n, {
    accountId: accounts.owner,
    providerKey: "tcgplayer",
    environment: "production",
    createdAt: madeAt(n),
    ...change,
  }),
];
const activated = (n: number, ...locations: readonly number[]): Event => [
  "activated",
  on(n, { credentialReference: credential, bindings: locations.map(binding) }),
];
const only = (kind: string, n: number): Event => [kind, on(n)];

const told: Readonly<Record<number, readonly Event[]>> = {
  [connections.selling]: [
    made(connections.selling),
    activated(connections.selling, 1, 2),
    only("paused", connections.selling),
    only("resumed", connections.selling),
  ],
  [connections.ebay]: [
    made(connections.ebay, { providerKey: "ebay", environment: "sandbox" }),
    activated(connections.ebay, 1),
    only("paused", connections.ebay),
  ],
  [connections.setup]: [made(connections.setup, { providerKey: "ebay" })],
  [connections.gone]: [made(connections.gone), activated(connections.gone, 3), only("disconnected", connections.gone)],
  [connections.resting]: [
    made(connections.resting),
    activated(connections.resting, 5),
    only("paused", connections.resting),
  ],
  [connections.quiet]: [made(connections.quiet), activated(connections.quiet, 6)],
  [connections.ofStranger]: [
    made(connections.ofStranger, { accountId: accounts.stranger }),
    activated(connections.ofStranger, 9),
  ],
  [connections.ofRecovery]: [
    made(connections.ofRecovery, { accountId: accounts.recovery }),
    activated(connections.ofRecovery, 8),
  ],
  [connections.elsewhere]: [
    made(connections.elsewhere, { providerKey: "card-market" }),
    activated(connections.elsewhere, 1),
  ],
  [streams.headless]: [activated(streams.headless)],
  [streams.twice]: [made(streams.twice), made(streams.twice)],
  [streams.unknownKind]: [made(streams.unknownKind), only("renamed", streams.unknownKind)],
  [streams.another]: [made(streams.another), only("paused", streams.more)],
  [streams.more]: [made(streams.more, { label: "more" })],
  [streams.onAfterTheEnd]: [
    made(streams.onAfterTheEnd),
    only("disconnected", streams.onAfterTheEnd),
    only("resumed", streams.onAfterTheEnd),
  ],
  [streams.unread]: [made(streams.unread)],
  // One that sells from no place.
  [streams.placeless]: [made(streams.placeless), activated(streams.placeless)],
};

/** What Channels stored after those of its connections. */
const later = 3;
/** How many events each context has that Channels follows. */
export const noted = {
  catalog: 5,
  identity: 2,
  inventory: 3,
  marketplace: 4,
  fulfillment: 2,
  channels: Object.values(told).flat().length + later,
} as const;

const status = (n: number) =>
  ({
    [connections.setup]: "pending-setup",
    [connections.gone]: "disconnected",
    [connections.ebay]: "paused",
    [connections.resting]: "paused",
  })[n] ?? "active";

/** The page of a connection, as the projection writes it from the events above. */
const page = (n: number) => {
  const events = told[n]!;
  const [, first] = events[0]!;
  const bindings = events.find(([kind]) => kind === "activated")?.[1].bindings ?? [];
  const isBound = status(n) !== "disconnected" && status(n) !== "pending-setup";
  return {
    connection_id: named(n),
    account_id: first.accountId,
    provider_key: first.providerKey,
    environment: first.environment,
    status: status(n),
    created_at: first.createdAt,
    created_at_instant: first.createdAt,
    credential_reference: isBound ? credential : null,
    bindings: isBound ? bindings : [],
    projection_updated_at: ago(day),
    last_stream_version: events.length,
  };
};

const pages = Object.values(connections).map(page);

/** What the composition of listings keeps of the same connections. */
const facts = pages.map(({ connection_id, account_id, provider_key, environment, status, last_stream_version }) => ({
  connection_id,
  account_id,
  provider_key,
  environment,
  status,
  updated_at: ago(day),
  connection_stream_version: last_stream_version,
}));

/** The connections of the owner and of others, with all that waits on them. */
export async function seedConnections(db: PgTransactionalPool) {
  const own = { channel_connections: pages, channels_connection_facts: facts };
  for (const rows of [own, listings.rows, ebay.rows, orders.rows, attention.rows])
    for (const [table, all] of Object.entries<readonly Row[]>(rows))
      for (const row of all) await insert(db, table, row);
}

export async function seedChannels(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const db = api.pools.channels;
    for (const [n, events] of Object.entries(told)) await append(db, Number(n), events);
    for (const [source, count] of Object.entries({ ...noted, channels: later }) as [keyof typeof noted, number][])
      await noteEvents(api.pools[source], source, count);
    await seedConnections(db);
    for (const [table, all] of Object.entries<readonly Row[]>(earnings.rows))
      for (const row of all) await insert(db, table, row);
    await earnings.seedElsewhere(api.pools);
    // The newest export has a SKU of a card that Channels itself knows none of.
    await insert(api.pools.inventory, "inventory_channel_sku_links", {
      account_id: accounts.owner,
      provider_key: "tcgplayer",
      sku_id: orders.skus.exported,
      connection_id: named(connections.selling),
      evidence_digest: print("matched"),
      listing: {},
      state: "matched",
      catalog_item_id: id("cat", listings.cards.matched),
      product_id: "product",
      next_attempt_at: ago(day),
      updated_at: ago(day),
    });
    return { callers, secrets: [...tokens, credential, words, "Rúnir"] };
  } finally {
    await api.close();
  }
}

const append = (pool: PgTransactionalPool, n: number, events: readonly Event[]) =>
  createPostgresEventStore({ pool }).appendToStream({
    streamId: `channels.connection-${named(n)}`,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: events.map(([kind, payload]) => ({
      eventType: `channels.connection.${kind}`,
      payload: toJsonObject(payload),
    })),
  });
