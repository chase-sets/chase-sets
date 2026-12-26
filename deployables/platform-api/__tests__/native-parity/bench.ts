import type { PlatformApiContextName } from "../../src/config";
import type { Caller, CallerName } from "./callers";
import { Comparison, type Ask } from "./compare";
import type { ParityConfig } from "./config";
import { createDatabases, type ContextUrls, type Databases } from "./databases";
import { nativeHosts, startTypeScriptApi, type NativeHost, type NativeHosts } from "./hosts";

export type Fixture = Readonly<{
  callers: Readonly<Record<CallerName, Caller>>;
  /** Tokens, and what callers wrote or were sent. None of it may be logged. */
  secrets: readonly string[];
}>;

type Grants = Readonly<Partial<Record<PlatformApiContextName, readonly string[]>>>;

/** The context whose routes are compared, and what they need. */
export type Subject = Readonly<{
  /** Also the last part of its path. */
  context: PlatformApiContextName;
  /** The other contexts whose databases take part, besides those every context needs. */
  others: readonly PlatformApiContextName[];
  /** What the native host's login may do for this context. Its README lists the same. */
  grants: Grants;
  seed: (urls: ContextUrls) => Promise<Fixture>;
}>;

/** What the native host's login needs whichever context it answers. The host's README lists the same. */
const always = {
  auth: [
    `SELECT ON auth_identity_accounts, auth_identity_memberships, auth_identity_user_memberships,
      auth_identity_users, event_store_events, identity_guest_checkout_tokens, identity_session_tokens`,
  ],
  identity: ["SELECT ON identity_linked_platform_authorizations"],
  "platform-operations": ["SELECT ON platform_policy_documents"],
} as const satisfies Grants;

export type Bench = Readonly<{
  compare: Comparison;
  fixture: Fixture;
  databases: Databases;
  hosts: NativeHosts;
  /** The native host that is in front now. */
  native: () => NativeHost;
  /** Puts a new native host in front. */
  restart: (settings?: Readonly<Record<string, string>>) => Promise<void>;
  /** Runs the context's projections to their end, on both sides. */
  sync: () => Promise<void>;
  /** A request for a path of the context. */
  at: (path: string, caller: CallerName, more?: Omit<Ask, "path">) => Ask;
  close: () => Promise<void>;
}>;

export async function openBench(config: ParityConfig, { context, others, grants, seed }: Subject): Promise<Bench> {
  const opened: (() => Promise<void>)[] = [];
  const close = async () => {
    for (const end of opened.splice(0).reverse()) await end();
  };
  try {
    let fixture: Fixture | undefined;
    const contexts = ["auth", "identity", "platform-operations", ...others, context] as const;
    const databases = await createDatabases(config, contexts, { ...always, ...grants }, async (urls) => {
      fixture = await seed(urls);
    });
    opened.push(databases.close);
    const { callers, secrets } = fixture!;
    const alone = await startTypeScriptApi(databases.urls.typescript);
    opened.push(alone.close);
    const behind = await startTypeScriptApi(databases.urls.native);
    opened.push(behind.close);
    const hosts = await nativeHosts(config, databases, behind.port, context);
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
        await Promise.all([alone.sync(context), behind.sync(context)]);
      },
      at: (path, caller, more = {}) => ({
        ...more,
        path: `/api/${context}${path}`,
        headers: { ...callers[caller].headers, ...more.headers },
      }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Route = readonly [method: "GET" | "POST", path: string, status: number, body?: unknown];

/**
 * Every kind of caller on every route. `status` is what one who may use the route is answered, and
 * `open` tells which paths need no session.
 */
export async function everyCaller(
  { compare, fixture, at }: Bench,
  routes: readonly Route[],
  open: (path: string) => boolean = () => false,
) {
  for (const [name, { standing }] of Object.entries(fixture.callers))
    for (const [method, path, status, body = {}] of routes)
      for (const verb of method === "GET" ? ["GET", "HEAD"] : ["POST"])
        await compare.same(
          `${verb} ${path} by ${name}`,
          open(path) ? status : { forbidden: 403, nobody: 401, allowed: status }[standing],
          at(path, name as CallerName, { method: verb, ...(verb === "POST" ? { body } : {}) }),
        );
}

/** Asks for all of it at once, half at either host of the native side. */
export async function atOnce({ compare }: Bench, name: string, allowed: readonly number[], asks: readonly Ask[]) {
  const answers = await Promise.all(asks.map((ask, n) => compare.alone(name, "native", ask, n % 2 ? "back" : "front")));
  const other = answers.filter(({ status }) => !allowed.includes(status));
  compare.note(name, other.length === 0 ? null : other.map(({ status, text }) => `${status} ${text}`).join(" | "));
  return answers;
}
