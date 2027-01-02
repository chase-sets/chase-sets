import { spawn, type ChildProcess } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { sealSecretEnvelope } from "@chase-sets/platform-runtime/secret-envelope";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import { encodeEnvelopeAad } from "../../credentials/domain/codecs";
import { buildChannelConnectionFactsProjectionHandlers } from "../../listing-composition/read-model/facts-projection";
import type { EbayAsked } from "./ebay-stand-in";

/** What the parity specs of the native jobs that read a seller's eBay listings share. */

export type Fixture = Readonly<{ url: URL; marker: string; binary: string; major: number }>;

/** The throwaway database and binary of one spec, whose variables begin with `prefix`. None of them leaves it out. */
export function readFixture(prefix: string, database: string): Fixture | undefined {
  const [url, marker, binary, given] = ["URL", "MARKER", "BINARY", "PG_MAJOR"].map(
    (name) => process.env[prefix + "_" + name],
  );
  // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
  const major = given ?? "18";
  if ([url, marker, binary].every((value) => value === undefined)) return undefined;
  const form = new RegExp(`^postgresql://${database}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${database}$`, "u");
  const parsed = url && form.test(url) ? URL.parse(url) : null;
  if (
    !parsed ||
    parsed.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid fixture for " + prefix);
  return { url: parsed, marker, binary, major: Number(major) };
}

export function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

export const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Makes each second schema an exact copy of the first, triggers aside. */
export async function mirrorSchemas(raw: PgTransactionalPool, pairs: readonly (readonly [string, string])[]) {
  await withPgTransaction(raw, async (db) => {
    // A copy needs no triggers, and no order among tables that refer to each other.
    await db.query("SET LOCAL session_replication_role = replica");
    for (const [from, to] of pairs) {
      const tables = await all(
        db,
        `SELECT c.relname AS name,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns
            FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
            WHERE c.relnamespace=$1::text::regnamespace AND c.relkind='r' GROUP BY c.relname`,
        [from],
      );
      await db.query("TRUNCATE " + tables.map(({ name }) => `${to}."${String(name)}"`).join(","));
      for (const { name, columns } of tables)
        await db.query(
          `INSERT INTO ${to}."${String(name)}" (${String(columns)}) OVERRIDING SYSTEM VALUE SELECT ${String(columns)} FROM ${from}."${String(name)}"`,
        );
      const sequences = await all(
        db,
        "SELECT relname AS name FROM pg_class WHERE relnamespace=$1::text::regnamespace AND relkind='S'",
        [from],
      );
      for (const { name } of sequences)
        await db.query(`SELECT setval('${to}."${String(name)}"',last_value,is_called) FROM ${from}."${String(name)}"`);
    }
  });
}

/** The incumbent's work under the job's lease. */
export async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

export const second = 1_000;
export const minute = 60 * second;
export const day = 1440 * minute;
export const usd = (value: string) => ({ value, currency: "USD" });

type Row = Readonly<Record<string, unknown>>;
export type Elsewhere = Readonly<{ listingId: string; listing: Row | null }>;
export type Made = Readonly<{ sku?: string | null; epid?: string | null; quantity?: number | null; price?: string }>;
export const madeItem = ({ sku = null, epid = null, quantity = 1, price = "15.00" }: Made) => ({
  sku,
  itemSellerProduct: { productIdentifiers: { ebayProduct: epid === null ? null : { productId: epid } } },
  itemTerms: {
    availability: { quantityAvailable: quantity },
    pricingTerms: { fixedPrice: { original: usd(price) } },
  },
});
/** A near mint card, or several, that the seller listed without the Inventory API. */
export const elsewhere = (
  listingId: string,
  title: string,
  made: Made | readonly Made[],
  changes: Row = {},
): Elsewhere => ({
  listingId,
  listing: {
    __typename: "SingleSkuListing",
    listingId,
    marketplace: "EBAY_US",
    listingOnHoldPolicies: null,
    listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
    sellerProduct: {
      title,
      itemCondition: {
        conditionDescriptors: [
          {
            conditionDescriptor: { conditionDescriptorId: "40001" },
            conditionDescriptorValues: [{ conditionDescriptorValueId: "400010" }],
            additionalInformation: null,
          },
        ],
      },
    },
    items: [made].flat().map(madeItem),
    ...changes,
  },
});

type Search = Readonly<{ variables: { input: { pagination: { pageCursor?: string } } } }>;
/** Where a search goes on from. */
export const cursorOf = (said: unknown) => (said as Search).variables.input.pagination.pageCursor;
/** One page of a seller's listings, as eBay answers a search for them. */
export function searched(listings: readonly Elsewhere[], said: unknown, most = 200) {
  const from = Number(/^after-(\d+)$/u.exec(cursorOf(said) ?? "after-0")?.[1]);
  const some = listings.slice(from, from + most);
  const to = from + some.length;
  const found = {
    listings: some.length ? some : null,
    pagination: listings.length
      ? { nextCursor: to < listings.length ? "after-" + to : null, totalElements: listings.length }
      : null,
  };
  return { data: { sellerListingSearch: { activeListings: { __typename: "SellerListings", ...found } } } };
}
/** eBay's word that a cursor ran out. */
export const cursorExpired = {
  data: {
    sellerListingSearch: {
      activeListings: {
        __typename: "SellerListingSearchInvalidInput",
        validationErrors: [{ __typename: "SellerListingSearchInvalidPageCursorError" }],
      },
    },
  },
};

/** Whose token a request came with. */
export const sellerOf = (headers: EbayAsked["headers"]) =>
  /^Bearer access-for-refresh-([a-z\d-]+)$/u.exec(headers.authorization ?? "")?.[1] ?? "nobody";

/** A request whole. The order of its headers says nothing, nor does what each runtime puts between a form's parts. */
export function requestText({ about, headers, body }: EbayAsked) {
  const boundary = /^multipart\/form-data; ?boundary=(.+)$/u.exec(headers["content-type"] ?? "")?.[1];
  const { "content-length": length, ...others } = headers;
  const said = Object.entries(boundary ? others : { ...others, "content-length": length }).sort();
  const whole = [about, JSON.stringify(said), body].join(" ");
  return boundary ? whole.replaceAll(boundary, "a-boundary") : whole;
}

/** When each pass of one side began and ended. */
export type Pass = readonly [start: number, end: number];
/** How far from a pass a time lies that it writes, however long after it began. A fixture moves some back as far. */
export const distances = [
  0, 10, 20, 40, 60, 80, 120, 160, 180, 240, 300, 320, 480, 600, 900, 960, 1200, 1920, 3600, 7200, 10800, 14400, 18000,
  20700, 21600, 86400,
].map((seconds) => seconds * second);
const instants = /\d{4}-\d\d-\d\dT\d\d(?::|%3A)\d\d(?::|%3A)\d\d(?:\.\d{1,6})?(?:Z|\+00:00)/gu;
/** A text without the times in it, which keep their form where a runtime wrote them, and those times. */
function parted(text: string) {
  const times: number[] = [];
  const plain = text.replace(instants, (at) => {
    times.push(Date.parse(at.replaceAll("%3A", ":")));
    return at.endsWith("Z") ? at.replace(/\d/gu, "0") : "a time";
  });
  return { plain, times };
}
/** Expects the same texts, and each time in them to be the same or as far from the same pass of its own side. */
export function alike(
  tag: string,
  [ours, theirs]: readonly [readonly string[], readonly string[]],
  [mine, others]: readonly [readonly Pass[], readonly Pass[]],
) {
  const [a, b] = [ours.map(parted), theirs.map(parted)];
  expect(
    a.map(({ plain }) => plain),
    tag,
  ).toEqual(b.map(({ plain }) => plain));
  const within = (at: number, [start, end]: Pass, distance: number) =>
    at - distance >= start - 5 && at - distance <= end + 5;
  for (const [n, { plain, times }] of a.entries())
    for (const [m, at] of times.entries()) {
      const other = b[n]!.times[m]!;
      if (at === other) continue;
      const placed = mine.some((pass, k) =>
        [...distances, ...distances.map((distance) => -distance)].some(
          (distance) => within(at, pass, distance) && within(other, others[k]!, distance),
        ),
      );
      if (!placed)
        throw new Error(
          tag + ": " + new Date(at).toISOString() + " and " + new Date(other).toISOString() + " in " + plain,
        );
    }
}
/** When something is due, by the last pass of its side. */
export function dueIn([start, end]: Pass, at: unknown) {
  const due = (at as Date).getTime();
  const distance = distances.find((distance) => due >= start - 5 + distance && due <= end + 5 + distance);
  return distance === undefined ? (due > end ? "due later" : "due") : "due in " + distance / second + " s";
}

/**
 * Everything a context's database holds, with what each runtime makes for itself named by what it is. `decided` names the
 * columns that a store or chance decides; every other column of every table is compared, as `plain` leaves its text.
 */
export async function everyRow(
  db: PgQueryable,
  decided: Readonly<Record<string, readonly string[]>>,
  plain: (text: string) => string,
) {
  const named = new Map<string, string>();
  const known = (text: string) =>
    text
      .replace(/\bevt_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
      .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu, (id) => named.get(id) ?? id);
  const [reserved] = await all(db, "SELECT to_regclass('channels_ebay_listing_census_reservations') AS is");
  // Channels alone has these.
  for (const { id, name } of await all(
    db,
    !reserved!.is
      ? "SELECT WHERE false"
      : `SELECT reservation_id::text AS id,'budget '||row_number() OVER (PARTITION BY binding_id ORDER BY reserved_at)||' of '||binding_id AS name
        FROM channels_ebay_listing_census_reservations`,
  ))
    named.set(String(id), String(name));
  for (const { id, name } of await all(
    db,
    "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
  ))
    named.set(String(id), String(name));
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const each = tables.map(({ name }) => {
    const left = (decided[String(name)] ?? []).map((column) => "'" + column + "'").join();
    return `SELECT '${String(name)}' AS name,(to_jsonb(t)-ARRAY[${left}]::text[])::text AS row FROM "${String(name)}" t`;
  });
  const found = (await all(db, each.join(" UNION ALL "))).map(({ name, row }) =>
    [String(name), plain(known(String(row)))].join(" "),
  );
  // By what they say, and only then by when.
  const rows = found.map((row) => [parted(row), row] as const);
  rows.sort(([a], [b]) =>
    a.plain === b.plain ? (String(a.times) < String(b.times) ? -1 : 1) : a.plain < b.plain ? -1 : 1,
  );
  // What is committed at once keeps its order.
  const events = await all(
    db,
    "SELECT stream_id||' '||event_type AS event FROM event_store_events ORDER BY global_position",
  );
  return [...rows.map(([, row]) => row), ...events.map(({ event }) => String(event))];
}

/** How the native job's own schedule row stands. The incumbent has none. */
export const scheduleOf = async (db: PgQueryable, job: string) =>
  (
    await all(
      db,
      `SELECT CASE WHEN next_run_at-last_started_at=interval_ms*interval '1 millisecond' THEN 'interval' ELSE 'other' END||
          CASE WHEN last_completed_at>=last_started_at THEN ' completed' ELSE ' unfinished' END AS is
        FROM platform_scheduled_runners WHERE runner_name=$1`,
      [job],
    )
  )
    .map((row) => String(row.is))
    .join();

/** A native binary that ended without saying what came of its pass. */
export const DIED = "the native runner exited without receipt";

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

/**
 * Runs passes of the native binary, which reaches the database by TLS as each of `logins`. `inputOf` says what else it
 * is told, and `heard` gets what it writes to its log.
 */
export async function withProbe<Host>(
  {
    fixture,
    logins,
    inputOf,
    heard,
  }: Readonly<{
    fixture: Fixture;
    logins: readonly (readonly [input: string, role: string, password: string])[];
    inputOf: (host?: Host) => Readonly<Record<string, unknown>>;
    heard: string[];
  }>,
  work: (probe: (host?: Host) => Promise<string>, kill: () => void) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-parity-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(fixture.url.port) });
    try {
      const addresses = logins.map(([input, role, password]) => {
        const login = new URL(fixture.url);
        login.username = role;
        login.password = password;
        login.hostname = "localhost";
        login.port = String(proxy.port);
        login.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return [input, login.href];
      });
      let running: ChildProcess | undefined;
      const probe = async (host?: Host) => {
        const proc = spawn(fixture.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          // Longer than the pass, which ends itself.
          timeout: 180_000,
          windowsHide: true,
        });
        running = proc;
        let result = "";
        let said = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        proc.stderr.setEncoding("utf8");
        proc.stderr.on("data", (chunk: string) => {
          said += chunk;
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ ...Object.fromEntries(addresses), marker: fixture.marker, ...inputOf(host) }));
        const ended = await done;
        heard.push(...said.split("\n").filter(Boolean));
        if (!ended) throw new Error(DIED);
        const receipt: unknown = JSON.parse(result);
        // Counts and fixed codes only: nothing of a seller's.
        if (typeof receipt !== "string" || !/^(?:[a-z ]+|ran \d+ \d+ \d+)$/u.test(receipt))
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe, () => running?.kill("SIGKILL"));
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Waits until a query finds something. */
export async function until(db: PgQueryable, what: string, sql: string, values: readonly unknown[] = []) {
  const last = Date.now() + 30_000;
  while ((await all(db, sql, values)).length === 0) {
    if (Date.now() > last) throw new Error("never saw " + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Whoever asked for something, connected a seller or changed a listing before either job ran. */
export const sellerContext = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;

/** Channels' own rows of a Connection follow what its stream says from here on. */
export async function foldConnection(db: PgTransactionalPool, connectionId: string, from = 0) {
  const kept = [buildChannelConnectionProjectionHandlers(db), buildChannelConnectionFactsProjectionHandlers(db)];
  const events = await createPostgresEventStore({ pool: db }).readStream({
    streamId: "channels.connection-" + connectionId,
  });
  for (const event of events.slice(from))
    for (const handlers of kept) await handlers[event.eventType]?.(toTransportEvent(event));
}

type Keyring = NonNullable<Parameters<typeof createChannelCredentialRuntime>[0]>;
/** Makes a Connection's credential one that opens and holds no tokens, which no key cures. */
export async function damageCredential(db: PgTransactionalPool, keyring: Keyring, connectionId: string) {
  const [row] = await all(db, "SELECT row_id FROM channels_connection_credentials WHERE connection_id=$1", [
    connectionId,
  ]);
  const envelope = (await createChannelCredentialRuntime(keyring).readMetadata(db, String(row!.row_id)))!;
  const { iv, ciphertext, tag } = sealSecretEnvelope(
    keyring.keys.get(envelope.keyId)!,
    encodeEnvelopeAad(envelope),
    Buffer.from("no-tokens"),
  );
  await db.query("UPDATE channels_connection_credentials SET iv=$2,ciphertext=$3,tag=$4 WHERE row_id=$1", [
    row!.row_id,
    iv,
    ciphertext,
    tag,
  ]);
}
