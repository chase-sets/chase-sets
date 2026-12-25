import type { PlatformApiContextName } from "../../src/config";
import { seedCollections, type CallerName, type Fixture } from "./collections-fixtures";
import { Comparison, type Ask } from "./compare";
import type { ParityConfig } from "./config";
import { createDatabases, type Databases } from "./databases";
import { nativeHosts, startTypeScriptApi, type NativeHost, type NativeHosts } from "./hosts";

const contexts = [
  "auth",
  "identity",
  "platform-operations",
  "catalog",
  "pricing",
  "collections",
] as const satisfies readonly PlatformApiContextName[];

/** All the native host's login may do. The READMEs of the host, Collections and product selection list the same. */
const grants = {
  auth: [
    `SELECT ON auth_identity_accounts, auth_identity_memberships, auth_identity_user_memberships,
      auth_identity_users, event_store_events, identity_guest_checkout_tokens, identity_session_tokens`,
  ],
  identity: ["SELECT ON identity_linked_platform_authorizations"],
  "platform-operations": ["SELECT ON platform_policy_documents"],
  catalog: ["SELECT ON catalog_admin_catalog_item_detail_pages, catalog_blueprints, catalog_dimension_options"],
  collections: [
    `SELECT ON collections_catalog_dimension_options, collections_catalog_dimensions, collections_catalog_items,
      collections_saved_list_lines, collections_saved_list_market_estimates, collections_saved_list_picker,
      collections_saved_list_summaries, collections_saved_list_valuation_lines,
      collections_saved_list_valuation_lists, event_projection_blocked_streams, event_projection_poison_events,
      event_projection_recovery_markers, event_subscription_checkpoints`,
    "SELECT, UPDATE ON collections_anonymous_owner_activation",
    "SELECT, INSERT, UPDATE ON collections_anonymous_saved_list_intents, event_store_streams",
    "SELECT, INSERT, UPDATE, DELETE ON collections_saved_list_operations",
    "SELECT, INSERT ON event_store_events",
    "USAGE ON SEQUENCE event_store_events_global_position_seq",
  ],
} as const satisfies Readonly<Partial<Record<PlatformApiContextName, readonly string[]>>>;

export type Bench = Readonly<{
  compare: Comparison;
  fixture: Fixture;
  databases: Databases;
  hosts: NativeHosts;
  /** The native host that is in front now. */
  native: () => NativeHost;
  /** Puts a new native host in front. */
  restart: (settings?: Readonly<Record<string, string>>) => Promise<void>;
  /** Runs Collections' projections to their end, on both sides. */
  sync: () => Promise<void>;
  /** A request for a path of Collections. */
  at: (path: string, caller: CallerName, more?: Omit<Ask, "path">) => Ask;
  close: () => Promise<void>;
}>;

export async function openBench(config: ParityConfig): Promise<Bench> {
  const opened: (() => Promise<void>)[] = [];
  const close = async () => {
    for (const end of opened.splice(0).reverse()) await end();
  };
  try {
    let fixture: Fixture | undefined;
    const databases = await createDatabases(config, contexts, grants, async (urls) => {
      fixture = await seedCollections(urls);
    });
    opened.push(databases.close);
    const { callers, secrets } = fixture!;
    const alone = await startTypeScriptApi(databases.urls.typescript);
    opened.push(alone.close);
    const behind = await startTypeScriptApi(databases.urls.native);
    opened.push(behind.close);
    const hosts = await nativeHosts(config, databases, behind.port, "collections");
    opened.push(hosts.close);
    let native = await hosts.start();
    return {
      compare: new Comparison(() => ({
        typescript: { front: alone.port, back: alone.port },
        native: { front: native.port, back: behind.port },
      })),
      fixture: { callers, secrets },
      databases,
      hosts,
      native: () => native,
      restart: async (settings) => {
        await native.stop("SIGTERM");
        native = await hosts.start(settings);
      },
      sync: async () => {
        await Promise.all([alone.sync("collections"), behind.sync("collections")]);
      },
      at: (path, caller, more = {}) => ({
        ...more,
        path: `/api/collections${path}`,
        headers: { ...callers[caller].headers, ...more.headers },
      }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
