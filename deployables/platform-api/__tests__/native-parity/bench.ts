import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configureDefaultDurableJobStreamLimiter,
  createDurableJobStreamLimiterFromRealtime,
} from "@chase-sets/platform-runtime/durable-job-events";
import { createPostgresRealtimeStreamLimiter } from "@chase-sets/platform-runtime/realtime";
import type { StripeConnectAccountsApi } from "@chase-sets/stripe-connect";
import type { PlatformApiContextName } from "../../src/config";
import { refusal, type Caller, type CallerName, type Needs } from "./callers";
import { startCarrier, type Carrier, type Mode } from "./carrier";
import { companies } from "./companies";
import { Comparison, type Answer, type Ask, type Door } from "./compare";
import type { ParityConfig } from "./config";
import {
  control as platform,
  createDatabases,
  sides,
  type ContextUrls,
  type DatabaseName,
  type Databases,
  type Side,
} from "./databases";
import { openCallLogs } from "./agent-call-logs";
import { ebayPorts, ebaySettings, startEbay, type EbaySettings } from "./ebay-notices";
import {
  nativeHosts,
  startTypeScriptApi,
  type Admission,
  type Logins,
  type NativeHost,
  type NativeHosts,
  type TypeScriptApi,
} from "./hosts";
import { startPictures, type Pictures } from "./pictures";
import { startStripe, type StripeStandIns } from "./stripe";
import { startVoyage, voyageKey, voyageKeyBehind, type Voyage } from "./voyage";

export type { Admission };

export type Fixture = Readonly<{
  callers: Readonly<Record<CallerName, Caller>>;
  /** Tokens, and what callers wrote or were sent. None of it may be logged. */
  secrets: readonly string[];
}>;

type Grants = Readonly<Partial<Record<DatabaseName, readonly string[]>>>;

/** The context whose routes are compared, and what they need. */
export type Subject = Readonly<{
  context: PlatformApiContextName;
  /** The native host's name for the routes that use the control tables, which are then in that context's database. */
  control?: string;
  /** The native host's name for routes that are no context's, where it has one of its own. */
  mount?: string;
  /** What its paths begin with, where that is not its name. */
  prefix?: string;
  /** What the native host answers, where that is not the context alone. */
  native?: string;
  /** The other contexts whose databases take part, besides those every context needs. */
  others: readonly PlatformApiContextName[];
  /** The projections that are run to their end, where some of the context's need a database that takes no part. */
  projections?: readonly string[];
  /** What the native host's login may do for this context, the platform's own database among them. Its README lists the same. */
  grants: Grants;
  seed: (urls: ContextUrls) => Promise<Fixture>;
  /** Whether some of its routes answer with a stream, which every host counts in the platform's own database. */
  hasStreams?: boolean;
  /** Whether both hosts keep what agents call, which is in the platform's own database too. Needs `hasStreams`. */
  keepsCalls?: boolean;
  /** The mode of the hosts' account at the carrier, where some routes need one. Each side has a stand-in of its own. */
  carrier?: Mode;
  /** Labels for channel orders are sold with that account though it is no test account. */
  sellsLive?: true;
  /** Whether both hosts have an account at a stand-in for Stripe. Without one the TypeScript API asks a fake. */
  asksStripe?: boolean;
  /** Whether both hosts take eBay's notices, with an application at a stand-in for it, and with which settings of it. */
  hearsEbay?: true | EbaySettings;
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

/** What it needs for one context, which may be among those it always needs. */
function neededFor(own: Grants): Grants {
  const needed: Record<string, readonly string[]> = { ...always };
  for (const [name, grants] of Object.entries(own)) needed[name] = [...(needed[name] ?? []), ...grants];
  return needed;
}

/** What it needs besides, in every database it has, to wait for handled events alone. The README lists the same. */
const toJudge = [
  `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
    event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
    event_store_events, event_subscription_checkpoints`,
  "USAGE ON SEQUENCE event_store_events_global_position_seq",
];

/** What the worker writes when it first runs the groups of a context. */
async function runGroups(databases: Databases, { projectionGroups }: TypeScriptApi, context: PlatformApiContextName) {
  for (const side of sides)
    for (const { targetContextName, projectionName, projectionRevision } of projectionGroups) {
      if (targetContextName !== context) continue;
      const db = databases.on(side, context);
      await db.query("INSERT INTO event_projection_group_revisions VALUES ($1, $2, $3, now()) ON CONFLICT DO NOTHING", [
        context,
        projectionName,
        projectionRevision,
      ]);
      await db.query(
        `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
          VALUES ($1, $2, 'active', now()) ON CONFLICT DO NOTHING`,
        [context, projectionName],
      );
    }
}

type Ports = Readonly<Record<Side, Readonly<Record<"front" | "back", number>>>>;

export type Bench = Readonly<{
  compare: Comparison;
  fixture: Fixture;
  databases: Databases;
  hosts: NativeHosts;
  /** What stands in for Stripe, where the subject asks it. */
  stripe: StripeStandIns | undefined;
  /** What stands in for the provider of embeddings, for every host. */
  voyage: Voyage;
  /** Each side's carrier, for a subject that has one. */
  carriers?: Readonly<Record<Side, Carrier>>;
  /** What stands in for the bucket with a facility's pictures, for every host. */
  pictures: Pictures;
  /** Where each side is asked now. */
  ports: () => Ports;
  /** The native host that is in front now. */
  native: () => NativeHost;
  /** Puts a new native host in front. */
  restart: (settings?: Readonly<Record<string, string>>) => Promise<void>;
  /** Puts both hosts in front anew, with or without the wait for handled events alone. */
  waitForHandledEvents: (only: boolean) => Promise<void>;
  /** Puts both hosts in front anew, with payout accounts kept with one of Stripe's two interfaces. */
  keepAccountsWith: (api: StripeConnectAccountsApi) => Promise<void>;
  /**
   * Puts both hosts in front anew, and what is behind the native one, which ask this of whoever registers and take
   * these logins.
   */
  admit: (admission?: Admission, logins?: Logins) => Promise<void>;
  /**
   * Puts both hosts in front anew, and what is behind the native one, as those of staging, which are told this of the
   * secret of the connector's drill and are called by these names.
   */
  asStaging: (drill: string, hosts: readonly string[]) => Promise<void>;
  /** Puts both hosts in front anew, and what is behind the native one, with these settings of eBay's and no other. */
  hear: (settings?: EbaySettings) => Promise<void>;
  /** Writes on both sides what the worker writes when it first runs the context's projections. */
  firstRun: () => Promise<void>;
  /**
   * Runs the context's projections to their end, on both sides, or those of another that takes part. `only` names
   * those of it that are run.
   */
  sync: (other?: PlatformApiContextName, only?: readonly string[]) => Promise<void>;
  /** A request for a path of the context. */
  at: (path: string, caller: CallerName, more?: Omit<Ask, "path">) => Ask;
  close: () => Promise<void>;
}>;

/** Whose statements run or wait on the server, and who holds them up. Statements carry no values. */
const activity = `SELECT datname, usename, application_name, pid, pg_blocking_pids(pid) AS blocked_by, state,
    wait_event_type, wait_event, now() - xact_start AS in_transaction, now() - query_start AS asked_ago,
    left(query, 400) AS statement
  FROM pg_stat_activity WHERE datname IS NOT NULL AND pid <> pg_backend_pid() ORDER BY datname, query_start`;

export async function openBench(
  config: ParityConfig,
  subject: Subject,
  shared: Readonly<Record<string, string>> = {},
): Promise<Bench> {
  const { context, control, mount = context, prefix = context, others, projections, grants, seed } = subject;
  const { native: owned = control ?? mount, hasStreams = false, keepsCalls = false } = subject;
  const { asksStripe = false, carrier, sellsLive, hearsEbay } = subject;
  const controlled = control === undefined ? undefined : context;
  const opened: (() => Promise<void>)[] = [];
  const close = async () => {
    for (const end of opened.splice(0).reverse()) await end();
  };
  try {
    let fixture: Fixture | undefined;
    const { handledEvents } = config;
    const stripe = asksStripe ? await startStripe() : undefined;
    if (stripe) opened.push(stripe.close);
    let carriers: Readonly<Record<Side, Carrier>> | undefined;
    if (carrier) {
      const start = () => startCarrier(carrier, sellsLive);
      carriers = { typescript: await start(), native: await start() };
      for (const { close: end } of Object.values(carriers)) opened.push(end);
    }
    const ebay = hearsEbay ? await startEbay() : undefined;
    /** What the hosts are told of eBay now. */
    const usual: EbaySettings = typeof hearsEbay === "object" ? hearsEbay : ebaySettings;
    let heard = usual;
    const setting = (only: boolean) => ({
      ...shared,
      ...stripe?.settings,
      ...carriers?.native.settings,
      ...(ebay && { ...heard, EBAY_KEYS_STAND_IN_ORIGIN: ebay.url, EBAY_STAND_IN_ORIGIN: ebay.url }),
      READ_CONSISTENCY_HANDLED_EVENTS_ENABLED: String(only),
    });
    const contexts = [
      ...new Set([
        "auth",
        "identity",
        "platform-operations",
        ...others,
        context,
        ...(grants[platform] ? ([platform] as const) : []),
      ] as const),
    ];
    const needed = neededFor(grants);
    const widened = Object.entries(needed).map(
      ([name, own]) => [name, name === platform ? own : [...own, ...toJudge]] as const,
    );
    const given: Grants = handledEvents ? Object.fromEntries(widened) : needed;
    const databases = await createDatabases(
      config,
      contexts,
      given,
      async (urls) => {
        fixture = await seed(urls);
      },
      hasStreams,
    );
    opened.push(databases.close);
    let places: ReturnType<typeof createPostgresRealtimeStreamLimiter> | undefined;
    if (hasStreams) {
      // As `main.ts` does, with what its settings are when nothing sets them.
      places = createPostgresRealtimeStreamLimiter({
        pool: databases.control(),
        leaseTtlMs: 30_000,
        renewIntervalMs: 10_000,
      });
      const limits = { maxActiveStreams: 1_000, maxActiveStreamsPerConnectionKey: 6 };
      configureDefaultDurableJobStreamLimiter(createDurableJobStreamLimiterFromRealtime(places, limits));
      opened.push(async () => configureDefaultDurableJobStreamLimiter(undefined));
    }
    const keeps = keepsCalls ? await openCallLogs(databases) : undefined;
    const { callers, secrets } = fixture!;
    const voyage = await startVoyage();
    opened.push(voyage.close);
    const pictures = await startPictures();
    opened.push(pictures.close);
    const keys = { typescript: voyageKey, native: voyageKeyBehind } as const;
    const incumbent = (
      side: Side,
      only: boolean,
      accounts?: StripeConnectAccountsApi,
      admission?: Admission,
      logins?: Logins,
      drill?: string,
    ) =>
      startTypeScriptApi(
        databases.urls[side],
        only,
        contexts.includes("marketplace"),
        controlled,
        false,
        places,
        keys[side],
        stripe?.urls[side],
        accounts,
        admission,
        logins,
        keeps?.(side),
        carriers?.[side].ports(),
        ebay && ebayPorts(heard),
        side,
        drill,
      );
    let alone = await incumbent("typescript", handledEvents);
    opened.push(() => alone.close());
    let behind = await incumbent("native", handledEvents);
    opened.push(() => behind.close());
    if (handledEvents) await runGroups(databases, alone, context);
    const hosts = await nativeHosts(config, databases, behind.port, owned, voyage, controlled);
    opened.push(hosts.close);
    let native = await hosts.start(setting(handledEvents));
    /** Which of Stripe's interfaces for accounts is used, once it was said. */
    let accountsApi: Readonly<Record<string, string>> = {};
    const restart = async (settings: Readonly<Record<string, string>> = {}) => {
      await native.stop("SIGTERM");
      const upstream = { PLATFORM_API_UPSTREAM: `http://127.0.0.1:${behind.port}` };
      native = await hosts.start({ ...setting(handledEvents), ...upstream, ...accountsApi, ...settings });
    };
    const replace = async (next: TypeScriptApi, settings: Readonly<Record<string, string>>) => {
      const last = alone;
      alone = next;
      await last.close();
      await restart(settings);
    };
    const ports = (): Ports => ({
      typescript: { front: alone.port, back: alone.port },
      native: { front: native.port, back: behind.port },
    });
    return {
      compare: new Comparison(ports, handledEvents, async (side) => {
        const file = join(await mkdtemp(join(tmpdir(), "parity-silence-")), `${side}.json`);
        const { rows } = await databases.on(side, context).query(activity);
        await writeFile(file, JSON.stringify({ activity: rows, log: native.log().slice(-200_000) }, null, 2));
        return file;
      }),
      ports,
      fixture: { callers, secrets: [...secrets, voyageKey] },
      databases,
      hosts,
      stripe,
      voyage,
      carriers,
      pictures,
      native: () => native,
      restart,
      waitForHandledEvents: async (only) => {
        await replace(await incumbent("typescript", only), setting(only));
      },
      keepAccountsWith: async (api) => {
        const next = await incumbent("typescript", handledEvents, api);
        accountsApi = { STRIPE_CONNECT_ACCOUNTS_API: api };
        await replace(next, {});
      },
      admit: async (admission, logins = {}) => {
        const next = await incumbent("typescript", handledEvents, undefined, admission, logins);
        const last = behind;
        behind = await incumbent("native", handledEvents, undefined, admission, logins);
        const { mode = "invitation", disposableEmailMode = "log-only", disposableEmailDomains = [] } = admission ?? {};
        await replace(next, {
          REGISTRATION_ADMISSION_MODE: mode,
          REGISTRATION_DISPOSABLE_EMAIL_MODE: disposableEmailMode,
          REGISTRATION_DISPOSABLE_EMAIL_DOMAINS: disposableEmailDomains.join(" , "),
          ...(logins.facebook && {
            FACEBOOK_SOCIAL_LOGIN_CLIENT_ID: companies.facebook.clientId,
            FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET: companies.facebook.clientSecret,
          }),
          ...(logins.workspaces && { ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS: logins.workspaces.join(" , ") }),
        });
        await last.close();
      },
      asStaging: async (drill, names) => {
        const told = [undefined, undefined, undefined, drill] as const;
        const next = await incumbent("typescript", handledEvents, ...told);
        const last = behind;
        behind = await incumbent("native", handledEvents, ...told);
        await replace(next, {
          DEPLOYMENT_ENVIRONMENT: "staging",
          CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256: drill,
          HOSTS: names.join(","),
        });
        await last.close();
      },
      hear: async (settings = usual) => {
        heard = settings;
        const next = await incumbent("typescript", handledEvents);
        const last = behind;
        behind = await incumbent("native", handledEvents);
        await replace(next, {});
        await last.close();
      },
      firstRun: () => runGroups(databases, alone, context),
      sync: async (other, only) => {
        const which = [other ?? context, only ?? (other ? undefined : projections)] as const;
        await Promise.all([alone.sync(...which), behind.sync(...which)]);
      },
      at: (path, caller, more = {}) => ({
        ...more,
        path: `/api/${prefix}${path}`,
        headers: { ...callers[caller].headers, ...more.headers },
      }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Route = readonly [
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  status: number,
  own?: Readonly<{ needs?: Needs; body?: unknown; isGetOnly?: boolean }>,
];

/**
 * Every kind of caller on every route. `status` is what one who may use the route is answered, and
 * `needs` is what opens a route that does not name anything else. A `POST` and a `PUT` carry an
 * empty object unless the route gives another body. A `GET` is asked as a `HEAD` too unless
 * `isGetOnly`. `told` is what `Comparison.same` takes.
 */
export async function everyCaller(
  { compare, fixture, at }: Bench,
  needs: Needs,
  routes: readonly Route[],
  told?: (answer: Answer) => string,
) {
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const [method, path, status, own] of routes)
      for (const verb of method === "GET" && !own?.isGetOnly ? ["GET", "HEAD"] : [method])
        await compare.same(
          `${verb} ${path} by ${name}`,
          refusal(caller, own?.needs ?? needs) ?? status,
          at(path, name as CallerName, {
            method: verb,
            ...(verb === "POST" || verb === "PUT" ? { body: own?.body ?? {} } : {}),
          }),
          { told },
        );
}

/** Asks for all of it at once, half at either host of the native side unless `doors` says otherwise. */
export async function atOnce(
  { compare }: Bench,
  name: string,
  allowed: readonly number[],
  asks: readonly Ask[],
  doors: readonly Door[] = ["front", "back"],
) {
  const answers = await Promise.all(asks.map((ask, n) => compare.alone(name, "native", ask, doors[n % doors.length])));
  const other = answers.filter(({ status }) => !allowed.includes(status));
  compare.note(name, other.length === 0 ? null : other.map(({ status, text }) => `${status} ${text}`).join(" | "));
  return answers;
}
