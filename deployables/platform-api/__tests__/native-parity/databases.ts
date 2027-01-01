import { randomBytes } from "node:crypto";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import type { PlatformApiContextName } from "../../src/config";
import { apiContextRegistry } from "../../src/context-registry";
import { clusterName, type ParityConfig } from "./config";

/** The TypeScript API alone, and the native host with a TypeScript API behind it. */
export const sides = ["typescript", "native"] as const;
export type Side = (typeof sides)[number];
/** The platform's own database, which is no context's. */
export const control = "control";
/** A context's database, or the platform's own. */
export type DatabaseName = PlatformApiContextName | typeof control;
/** The platform's own is there only where a spec needs it. */
export type ContextUrls = Readonly<Record<PlatformApiContextName, string> & Partial<Record<typeof control, string>>>;

const contextNames = apiContextRegistry.map(({ contextName }) => contextName);
/** The native host's only login. It owns nothing. */
export const role = "platform_api_native";
/** The platform's own database, which both sides share. The streams of every host are counted there. */
const controlName = "platform_control";

/** What a wait reads in the context whose change the caller made. */
const waits = ["SELECT ON event_store_events", "USAGE ON SEQUENCE event_store_events_global_position_seq"] as const;

export type Databases = Readonly<{
  /** The superuser's address of every context's database. One that is not part of the test does not exist. */
  urls: Readonly<Record<Side, ContextUrls>>;
  /**
   * The native host's address of each of its side's databases, through the TLS port given. As the TypeScript API
   * does, it has one of every other context's too, which does not exist: a wait asks there and learns nothing.
   */
  nativeUrls: (port: number, ca: string) => Readonly<Record<string, string>>;
  /** SQL as the superuser, on one side's database of a context. */
  on: (side: Side, context: DatabaseName) => PgTransactionalPool;
  /** SQL as the superuser on the platform's own database that both sides count their streams in, where the test has one. */
  control: () => PgTransactionalPool;
  close: () => Promise<void>;
}>;

/**
 * Two copies of the same seeded databases, one for each side.
 *
 * `grants` names what the native host's login may do in each context it reads or writes; anything
 * else it tried would fail the request. In a context without an entry it may read what a wait asks for.
 *
 * The platform's own database is one for both sides where it has their streams.
 */
export async function createDatabases(
  config: ParityConfig,
  all: readonly DatabaseName[],
  grants: Readonly<Partial<Record<DatabaseName, readonly string[]>>>,
  seed: (urls: ContextUrls) => Promise<void>,
  hasStreams = false,
): Promise<Databases> {
  const controlUrl = new URL(config.url);
  controlUrl.pathname = `/${controlName}`;
  const isShared = hasStreams && all.includes(control);
  const contexts = all.filter((context) => !isShared || context !== control);
  const name = (owner: string, context: string) => `${owner}_${context.replaceAll("-", "_")}`;
  const urlsOf = (owner: string) =>
    Object.fromEntries(
      [...contextNames, ...(all.includes(control) ? ([control] as const) : [])].map((context) => {
        if (isShared && context === control) return [context, controlUrl.href];
        const url = new URL(config.url);
        url.pathname = `/${contexts.includes(context) ? name(owner, context) : "not_part_of_this_test"}`;
        return [context, url.href];
      }),
    ) as Readonly<Record<DatabaseName, string>>;
  const admin = createMultiContextTestPools({ admin: config.url.href });
  const password = randomBytes(32).toString("hex");
  try {
    const fresh = await admin.admin.query<{ fresh: boolean }>(
      `SELECT current_database() = $1 AND current_user = $1 AND session_user = $1 AND r.rolsuper AND d.datdba = r.oid
          AND shobj_description(d.oid, 'pg_database') = $2
          AND current_setting('server_version_num')::int / 10000 = $3
          AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN ($1, 'postgres', 'template0', 'template1'))
          AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = $4) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`,
      [clusterName, `platform-api-native-parity:${config.marker}`, config.major, role],
    );
    if (fresh.rows[0]?.fresh !== true) throw new Error("the parity cluster is not the fresh, marked one it must be");

    const templates = urlsOf("template");
    for (const context of contexts) await admin.admin.query(`CREATE DATABASE ${name("template", context)}`);
    const pools = createMultiContextTestPools(
      Object.fromEntries(contexts.map((context) => [context, templates[context]])),
    );
    try {
      for (const { contextName, module } of apiContextRegistry) {
        const pool = pools[contextName];
        if (pool) await bootstrapContextDatabase(module as Parameters<typeof bootstrapContextDatabase>[0], pool);
      }
      if (pools[control]) await bootstrapPlatformControlPlane(pools[control]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
    if (hasStreams) {
      await admin.admin.query(`CREATE DATABASE ${controlName}`);
      const shared = createMultiContextTestPools({ [control]: controlUrl.href });
      try {
        await bootstrapPlatformControlPlane(shared[control]!);
      } finally {
        await closeMultiContextTestPools(shared);
      }
    }
    await seed(templates);

    await admin.admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    for (const context of contexts) {
      await admin.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [
        name("template", context),
      ]);
      for (const side of sides)
        await admin.admin.query(`CREATE DATABASE ${name(side, context)} TEMPLATE ${name("template", context)}`);
    }
  } catch (error) {
    await closeMultiContextTestPools(admin);
    throw error;
  }
  await closeMultiContextTestPools(admin);

  const urls = { typescript: urlsOf("typescript"), native: urlsOf("native") };
  const poolsOf = (side: Side) =>
    createMultiContextTestPools(Object.fromEntries(contexts.map((context) => [context, urls[side][context]])));
  const pools = { typescript: poolsOf("typescript"), native: poolsOf("native") };
  const shared = createMultiContextTestPools<string>(hasStreams ? { control: controlUrl.href } : {});
  const counted = () => {
    const pool = shared.control;
    if (!pool) throw new Error("the platform's own database is not part of this test");
    return pool;
  };
  const on = (side: Side, context: DatabaseName) => {
    const pool = isShared && context === control ? shared.control : pools[side][context];
    if (!pool) throw new Error(`${context} is not part of this test`);
    return pool;
  };
  const close = async () => {
    await closeMultiContextTestPools(shared);
    for (const side of sides) await closeMultiContextTestPools(pools[side]);
  };
  try {
    for (const context of all) {
      const allowed = grants[context] ?? (context === control ? [] : waits);
      for (const grant of allowed) await on("native", context).query(`GRANT ${grant} TO ${role}`);
    }
    if (hasStreams) {
      await counted().query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON platform_realtime_stream_leases, platform_realtime_stream_counters TO ${role}`,
      );
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    urls,
    on,
    control: counted,
    close,
    nativeUrls: (port, ca) => {
      const its = (href: string) => {
        const url = new URL(href);
        url.username = role;
        url.password = password;
        url.hostname = "localhost";
        url.port = String(port);
        url.search = String(new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: ca }));
        return url.href;
      };
      return Object.fromEntries([
        ...[...contextNames, ...(contexts.includes(control) ? ([control] as const) : [])].map((context) => [
          context === control
            ? "PLATFORM_CONTROL_DATABASE_URL"
            : `DATABASE_URL_${context.replaceAll("-", "_").toUpperCase()}`,
          its(urls.native[context]),
        ]),
        ...(hasStreams ? [["PLATFORM_CONTROL_DATABASE_URL", its(controlUrl.href)]] : []),
      ]) as Readonly<Record<string, string>>;
    },
  };
}
