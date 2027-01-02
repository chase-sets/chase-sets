import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as channelsModule } from "@chase-sets/channels";
import { isChannelsServices } from "@chase-sets/channels/server";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createPricingHostPorts } from "@chase-sets/pricing/server";
import { module as pricingModule } from "../../../../index";

const name = "pricing_seller_market_evidence_runner_parity";
const projection = "pricing-seller-market-evidence-projection";
const leaseName = "projection-group:pricing." + projection;
// The group's members in the order it runs them, each with its own source schema and reader.
const members = ["channels", "identity"] as const;
type Source = (typeof members)[number];
type Sources = Record<Source, PgTransactionalPool>;
const keys = members.map((source) => `${projection}:${source}:v1`);
const roles = [
  "evidence_channels_reader",
  "evidence_identity_reader",
  "evidence_target_writer",
  "evidence_lease_writer",
] as const;
/** What the fixture calls the login of each role. */
const logins = [...members, "target", "control"] as const;
const schemas = [
  // Channels' events, and the tables a pseudonym is resolved in.
  "evidence_channels",
  "evidence_identity_events",
  "evidence_native",
  "evidence_control",
  "evidence_incumbent",
  "incumbent_control",
] as const;
/** Every table the group writes. */
const tables = [
  "pricing_seller_market_captures",
  "pricing_seller_market_sales",
  "pricing_seller_market_asks",
  "pricing_seller_market_account_erasures",
  "pricing_seller_market_subject_withdrawals",
] as const;
/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.PRICING_SELLER_MARKET_EVIDENCE_RUNNER_URL,
    marker = process.env.PRICING_SELLER_MARKET_EVIDENCE_RUNNER_MARKER,
    binary = process.env.PRICING_SELLER_MARKET_EVIDENCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_SELLER_MARKET_EVIDENCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_seller_market_evidence_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_seller_market_evidence_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid seller market evidence runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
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

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "pricing-seller-market-evidence-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const sources: Sources = { channels: pool("evidence_channels"), identity: pool("evidence_identity_events") };
  await sources.channels.query(composeModuleSchemaSql(channelsModule));
  await sources.identity.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const [i, source] of members.entries()) {
    // Each source's positions start in their own thousand, so a checkpoint names the source its member read.
    await sources[source].query(
      `ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${(i + 1) * 1000 + 1}`,
    );
    await sources[source].query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${roles[i]}`,
    );
  }
  await sources.channels.query(
    "GRANT SELECT ON channel_seller_market_evidence_subjects,channel_tcgplayer_seller_binding_accounts TO evidence_channels_reader",
  );
  const native = pool("evidence_native"),
    control = pool("evidence_control"),
    inc = pool("evidence_incumbent"),
    otherControl = pool("incumbent_control");
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // Sales and asks go with their capture. A reset clears the subscriptions'
  // ledger, checkpoints and markers, and none of the evidence.
  await native.query(`GRANT SELECT,INSERT,DELETE ON pricing_seller_market_captures TO evidence_target_writer;
        GRANT INSERT ON pricing_seller_market_sales TO evidence_target_writer;
        GRANT SELECT,INSERT,DELETE ON pricing_seller_market_asks TO evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_seller_market_account_erasures,pricing_seller_market_subject_withdrawals TO evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO evidence_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO evidence_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

// The worker builds the subscriptions and the group from Pricing's manifest, and
// gives Pricing the lookup Channels resolves a pseudonym with.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const channels = channelsModule.createServices(createProjectionAwarePool(sources.channels), {
    channelSaleRecorder: async () => {
      throw new Error("no sale in this fixture");
    },
  });
  if (!isChannelsServices(channels)) throw new Error("channels services expected");
  const hostPorts = createPricingHostPorts({
    hasPricingPool: true,
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    getChannelConnections: () => undefined,
    getSellerMarketEvidenceSubjects: () => channels.connectorFeed.resolveSellerMarketEvidenceSubject,
  });
  if (!hostPorts) throw new Error("pricing host ports expected");
  const services = pricingModule.createServices(createProjectionAwarePool(target), hostPorts);
  const runners = pricingModule.buildSubscriptions!(services)
    .filter((s) => s.projectionName === projection)
    .map((s) => createSubscriptionRunner("pricing", target, sources[s.sourceContextName as Source], s));
  const resolved = resolveModuleProjectionGroups(
    [
      // The group mounts only where all of its sources do, which count by name.
      ...members.map((contextName) => ({
        contextName,
        mountRole: "source-only" as const,
        module: pricingModule,
        services,
        pool: sources[contextName],
        projectionHandlerSets: [],
      })),
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...pricingModule,
          eventReactions: [],
          eventSubscriptions: pricingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: pricingModule.projectionGroups?.filter((g) => g.projectionName === projection),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the seller market evidence lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const checkpoints = (db: PgQueryable) =>
  all(
    db,
    `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
    [projection],
  );
/** Every column of every row the group writes, by table. */
const evidence = async (db: PgQueryable) =>
  Object.fromEntries(
    await Promise.all(
      tables.map(async (table) => [
        table,
        (await all(db, `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).map(({ row }) => row),
      ]),
    ),
  ) as Record<(typeof tables)[number], Record<string, unknown>[]>;
/** Whose captures there are of which products, each with how many sales and asks it holds. */
const captured = async (db: PgQueryable) =>
  (
    await all(
      db,
      `SELECT request_id,provider_product_id AS product,seller_account_id AS account,connection_id AS connection,
          (SELECT count(*)::int FROM pricing_seller_market_sales s WHERE (s.request_id,s.provider_product_id)=(c.request_id,c.provider_product_id)) AS sales,
          (SELECT count(*)::int FROM pricing_seller_market_asks a WHERE (a.request_id,a.provider_product_id)=(c.request_id,c.provider_product_id)) AS asks
        FROM pricing_seller_market_captures c ORDER BY request_id COLLATE "C",provider_product_id`,
    )
  ).map((row) => [row.request_id, row.product, row.account, row.connection, row.sales, row.asks].join(" "));
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
  );
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent the message of its error.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
  ),
});
const generation = async (db: PgQueryable) =>
  (
    await all(
      db,
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  )[0];
// The row count of every table: a handler that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

/** `alone` names no Channels to resolve pseudonyms in; `second` is another worker's pass. */
type ProbeInput = {
  step?: "recover" | "rebuild";
  retry?: string;
  checkpoint?: string;
  alone?: true;
  second?: true;
};
/** `killed` ends the process where it stands. */
type Probe = (input?: ProbeInput, killed?: AbortSignal) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pricing-seller-market-evidence-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const endpoints: Record<string, string> = {};
      for (const [i, role] of roles.entries()) {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        endpoints[logins[i]!] = u.href;
      }
      const probe: Probe = async (input = {}, killed) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
          killSignal: "SIGKILL",
          ...(killed ? { signal: killed } : {}),
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const resolver = input.alone ? {} : { resolver: endpoints.channels };
        proc.stdin.end(JSON.stringify({ ...endpoints, ...resolver, marker: config.marker, ...input }));
        if (!(await done)) {
          if (killed?.aborted) return "killed";
          throw new Error("seller market evidence runner exited without receipt");
        }
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const hour = 60 * 60_000;
const day = 24 * hour;
const started = Date.now();
const ago = (ms: number) => new Date(started - ms).toISOString();
type Payload = Record<string, unknown>;
type Fact = readonly [type: string, payload: Payload, stream: string];

const pseudonym = (n: number) => `0a1b2c3d-4e5f-4a6b-8c7d-${String(n).padStart(12, "0")}`;
/** The pseudonyms Channels links, each with its connection and account. */
const linked = {
  a: [pseudonym(1), "chn_a", "acc_a"],
  b: [pseudonym(2), "chn_b", "acc_b"],
  // Seller a's other connection, which is gone before the last replays.
  leaving: [pseudonym(3), "chn_leaving", "acc_a"],
  // Channels has closed one bound account and not the other.
  closed: [pseudonym(4), "chn_closed", "acc_closed"],
  open: [pseudonym(5), "chn_open", "acc_open"],
  // Identity closes this account, which Channels has yet to hear of.
  gone: [pseudonym(6), "chn_gone", "acc_gone"],
  withdrawn: [pseudonym(8), "chn_withdrawn", "acc_withdrawn"],
} as const;
const subjects = Object.fromEntries(Object.entries(linked).map(([who, [subject]]) => [who, subject])) as Record<
  keyof typeof linked,
  string
>;

const sale = (more: Payload = {}) => ({
  condition: "Near Mint",
  variant: "Normal",
  language: "English",
  listingType: "ListingWithoutPhotos",
  quantity: 1,
  unitPriceAmount: "2.00",
  shippingAmount: "0.99",
  soldAt: ago(2 * hour),
  ...more,
});
const ask = (more: Payload = {}) => ({
  sellerOrdinal: 1,
  condition: "Near Mint",
  printing: "Normal",
  language: "English",
  deliveredAmount: "3.00",
  ...more,
});
const answer = (rows: unknown, more: Payload = {}) => ({ status: "observed", coverage: "complete", rows, ...more });
const product = (providerProductId: unknown, more: Payload = {}) => ({
  catalogItemId: `cat_${String(providerProductId)}`,
  providerProductId,
  sales: answer([sale()]),
  listings: answer([ask()]),
  ...more,
});
const evidenceStream = (request: string) => "channels.seller-market-evidence-" + request;
const admitted = (requestId: string, subject: unknown, more: Payload = {}, stream = requestId): Fact => [
  "channels.seller-market-evidence.admitted",
  {
    requestId,
    subject,
    providerKey: "tcgplayer",
    currencyCode: "USD",
    issuedAt: ago(hour),
    capturedAt: ago(hour),
    products: [product(101)],
    ...more,
  },
  evidenceStream(stream),
];
/** A read of these products so long before the others. */
const read = (requestId: string, before: number, products: readonly Payload[], more: Payload = {}): Fact =>
  admitted(requestId, more.subject ?? subjects.a, { capturedAt: ago(hour + before), products, ...more });
/** An admission of one product with these members. */
const with101 = (requestId: string, more: Payload): Fact =>
  admitted(requestId, subjects.a, { products: [product(101, more)] });
const withdrawal = (payload: Payload, stream: string): Fact => [
  "channels.seller-market-evidence.withdrawn",
  { reason: "disconnected", ...payload },
  evidenceStream(stream),
];
const closed = (stream: string): Fact => ["identity.account.closed", {}, "identity." + stream];

// Every way an admission is kept or left out, each with the captures it adds:
// request, product, account, connection, sales and asks.
const admissions: readonly (readonly [Fact, readonly string[]])[] = [
  [
    admitted("req_1", subjects.a, {
      products: [
        product(101, {
          sales: answer([sale(), sale({ quantity: 0, unitPriceAmount: "0", listingType: "" })]),
          listings: answer([ask(), ask({ sellerOrdinal: 1, deliveredAmount: "2.50" }), ask({ sellerOrdinal: 7 })]),
        }),
        product(102, {
          sales: answer([], { status: "not-requested", coverage: "none" }),
          listings: answer([], { status: "unavailable", coverage: "none" }),
        }),
      ],
    }),
    ["req_1 101 acc_a chn_a 2 3", "req_1 102 acc_a chn_a 0 0"],
  ],
  // The same request again adds the product that is new, and leaves the rest as it was.
  [
    admitted(
      "req_1",
      subjects.a,
      { currencyCode: "EUR", products: [product(101, { catalogItemId: "cat_other" }), product(103)] },
      "req_1_again",
    ),
    ["req_1 103 acc_a chn_a 1 1"],
  ],
  // Listings that were asked for in one printing and language, or in one language only.
  [
    admitted("req_only", subjects.a, {
      products: [
        product(105, { listings: answer([ask()], { printing: "Holofoil", language: "English" }) }),
        product(106, { listings: answer([ask()], { language: "Japanese" }) }),
      ],
    }),
    ["req_only 105 acc_a chn_a 1 1", "req_only 106 acc_a chn_a 1 1"],
  ],
  [admitted("req_2", subjects.b, { currencyCode: "EUR" }), ["req_2 101 acc_b chn_b 1 1"]],
  [admitted("req_leaving", subjects.leaving), ["req_leaving 101 acc_a chn_leaving 1 1"]],
  // PostgreSQL reads a number, a flag and a text for its column, and rounds an amount to the cent.
  [
    admitted("req_values", subjects.a, {
      products: [
        product("104", {
          catalogItemId: 7,
          sales: answer(
            [
              sale({
                condition: 7,
                variant: false,
                language: 'En\\glish "1"',
                quantity: " 3 ",
                unitPriceAmount: 2.345,
                shippingAmount: "0.995",
                soldAt: "2026-12-01T10:00:00.123456+02:00",
              }),
              sale({ condition: "NULL", variant: "{}", language: "", unitPriceAmount: 1e-7 }),
            ],
            { coverage: 2 },
          ),
          listings: answer([ask({ sellerOrdinal: "2", printing: true, deliveredAmount: 10 })], {
            coverage: "",
            printing: 7,
            language: null,
          }),
        }),
      ],
    }),
    ["req_values 104 acc_a chn_a 2 1"],
  ],
  // A repeated product within one admission keeps its first capture.
  [
    admitted("req_twice", subjects.a, { products: [product(101), product(101, { sales: answer([]) })] }),
    ["req_twice 101 acc_a chn_a 1 1"],
  ],
  // A read that observed a card's asks deletes the seller's own from more than a
  // day before it, in its currency, unless its listings failed part way or
  // contradict themselves. Every sale stays.
  [
    read(
      "req_n_old",
      3 * day,
      [201, 202, 203, 204, 205, 207, 208, 209].map((id) => product(id)),
    ),
    [
      "req_n_old 201 acc_a chn_a 1 0",
      "req_n_old 202 acc_a chn_a 1 1",
      "req_n_old 203 acc_a chn_a 1 0",
      "req_n_old 204 acc_a chn_a 1 0",
      "req_n_old 205 acc_a chn_a 1 0",
      "req_n_old 207 acc_a chn_a 1 1",
      "req_n_old 208 acc_a chn_a 1 1",
      "req_n_old 209 acc_a chn_a 1 0",
    ],
  ],
  [read("req_n_past", day + 1, [product(206)]), ["req_n_past 206 acc_a chn_a 1 0"]],
  [read("req_n_seller", 3 * day, [product(201)], { subject: subjects.b }), ["req_n_seller 201 acc_b chn_b 1 1"]],
  [read("req_n_currency", 3 * day, [product(201)], { currencyCode: "EUR" }), ["req_n_currency 201 acc_a chn_a 1 1"]],
  // Exactly a day before the next one, which leaves it.
  [read("req_n_day", day, [product(201)]), ["req_n_day 201 acc_a chn_a 1 1"]],
  [
    read("req_n_now", 0, [
      product(201),
      // One whose asks were not given, and one that has none.
      product(202, { listings: answer([], { status: "unavailable", coverage: "none" }) }),
      product(203, { listings: answer([]) }),
      product(206),
      product(207, { listings: answer([ask()], { coverage: "unknown" }) }),
      product(208, { listings: answer([ask()], { coverage: "inconsistent" }) }),
      // Only the coverage of its listings counts.
      product(209, { sales: answer([sale()], { coverage: "inconsistent" }) }),
    ]),
    [
      "req_n_now 201 acc_a chn_a 1 1",
      "req_n_now 202 acc_a chn_a 1 0",
      "req_n_now 203 acc_a chn_a 1 0",
      "req_n_now 206 acc_a chn_a 1 1",
      "req_n_now 207 acc_a chn_a 1 1",
      "req_n_now 208 acc_a chn_a 1 1",
      "req_n_now 209 acc_a chn_a 1 1",
    ],
  ],
  // One request in two events of its stream, each with another product.
  [read("req_n_split", 0, [product(204)]), ["req_n_split 204 acc_a chn_a 1 1"]],
  [read("req_n_split", 0, [product(205)]), ["req_n_split 205 acc_a chn_a 1 1"]],
  // An older read that arrives late keeps its asks until the next one.
  [read("req_n_late", 10 * day, [product(201)]), ["req_n_late 201 acc_a chn_a 1 1"]],
  // Kept for 180 days. A time that is no date is no longer ago than that. Each
  // is of a card of its own, whose asks no other read replaces.
  [
    read("req_edge", 180 * day - 2 * hour, [product(101, { catalogItemId: "cat_edge" })]),
    ["req_edge 101 acc_a chn_a 1 1"],
  ],
  [admitted("req_old", subjects.a, { capturedAt: ago(180 * day + hour) }), []],
  [
    admitted("req_forever", subjects.a, {
      capturedAt: "infinity",
      products: [product(101, { catalogItemId: "cat_forever" })],
    }),
    ["req_forever 101 acc_a chn_a 1 1"],
  ],
  // Pseudonyms Channels does not link, among them ones it could not have given out.
  [admitted("req_unknown", pseudonym(7)), []],
  [admitted("req_upper", subjects.a.toUpperCase()), []],
  [admitted("req_name", "acc_a"), []],
  // Accounts Channels has closed, bound and left open, and not yet heard of the closure of.
  [admitted("req_closed", subjects.closed), []],
  [admitted("req_open", subjects.open), ["req_open 101 acc_open chn_open 1 1"]],
  [admitted("req_gone", subjects.gone), ["req_gone 101 acc_gone chn_gone 1 1"]],
  [admitted("req_none", subjects.a, { products: [] }), []],
  [admitted("req_blank", subjects.a, { products: "" }), []],
];
/** `[name, path, value, mended]`: values the native runner does not evaluate, where they stand, and one it does. */
const unread: readonly (readonly [string, readonly string[], unknown, unknown])[] = [
  ["capturedAt", ["capturedAt"], ago(day).slice(0, 10), ago(day)],
  ["catalogItemId", ["products", "0", "catalogItemId"], ["cat_1"], "cat_1"],
  ["coverage", ["products", "0", "sales", "coverage"], { pages: 1 }, "complete"],
  ["rows", ["products", "0", "listings", "rows"], { 0: ask() }, []],
  ["language", ["products", "0", "listings", "rows", "0", "language"], { code: "en" }, "English"],
  ["printing of all", ["products", "0", "listings", "printing"], ["Holofoil"], "Holofoil"],
];
function placed([type, payload, stream]: Fact, path: readonly string[], value: unknown): Fact {
  const copy = structuredClone(payload);
  const at = path.slice(0, -1).reduce<Payload>((node, step) => node[step] as Payload, copy);
  at[path.at(-1)!] = value;
  return [type, copy, stream];
}
// Admissions and withdrawals the incumbent's handler throws on or a table
// refuses. Each quarantines its own stream.
const refused: readonly Fact[] = [
  admitted("bad_subject", undefined),
  admitted("bad_subject_blank", ""),
  admitted("bad_subject_number", 7),
  withdrawal({}, "bad_withdrawal"),
  withdrawal({ subject: [subjects.a] }, "bad_withdrawal_list"),
  admitted("bad_products", subjects.a, { products: null }),
  admitted("bad_products_text", subjects.a, { products: "one" }),
  admitted("bad_products_object", subjects.a, { products: { 0: product(101) } }),
  admitted("bad_product", subjects.a, { products: [product(101), null] }),
  with101("bad_sales", { sales: undefined }),
  with101("bad_listings", { listings: null }),
  with101("bad_rows", { sales: { status: "observed", coverage: "complete" } }),
  with101("bad_row", { listings: answer([ask(), null]) }),
  admitted("bad_request", subjects.a, { requestId: null }),
  admitted("bad_currency", subjects.a, { currencyCode: "usd" }),
  admitted("bad_time", subjects.a, { capturedAt: undefined }),
  admitted("bad_time_blank", subjects.a, { capturedAt: "" }),
  with101("bad_item", { catalogItemId: undefined }),
  with101("bad_product_id", { providerProductId: 0 }),
  with101("bad_product_fraction", { providerProductId: 1.5 }),
  with101("bad_status", { sales: answer([], { status: "seen" }) }),
  with101("bad_coverage", { listings: answer([], { coverage: undefined }) }),
  with101("bad_quantity", { sales: answer([sale({ quantity: -1 })]) }),
  with101("bad_quantity_flag", { sales: answer([sale({ quantity: true })]) }),
  with101("bad_price", { sales: answer([sale({ unitPriceAmount: "-0.01" })]) }),
  with101("bad_price_text", { sales: answer([sale({ unitPriceAmount: "two" })]) }),
  with101("bad_price_size", { sales: answer([sale({ unitPriceAmount: "10000000000" })]) }),
  with101("bad_shipping", { sales: answer([sale({ shippingAmount: undefined })]) }),
  with101("bad_sold", { sales: answer([sale(), sale({ soldAt: "not a time" })]) }),
  with101("bad_ordinal", { listings: answer([ask({ sellerOrdinal: 0 })]) }),
  with101("bad_ordinal_fraction", { listings: answer([ask({ sellerOrdinal: 1.5 })]) }),
  with101("bad_language", { listings: answer([ask({ language: undefined })]) }),
  // A row that is no object holds nothing.
  with101("bad_row_number", { sales: answer([7]) }),
];

const config = configuration();
it.skipIf(!config)(
  "projects a seller's own market evidence natively with the incumbent's rows, checkpoints, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing seller market evidence fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { sources, native, control, inc, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const { channels } = sources;
      const context = {
        tenantId: "tnt_evidence_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stores = Object.fromEntries(
        members.map((source) => [source, createPostgresEventStore({ pool: sources[source] })]),
      ) as Record<Source, ReturnType<typeof createPostgresEventStore>>;
      async function append(source: Source, [eventType, payload, streamId]: Fact) {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload: payload as JsonObject }],
        });
        return fact!;
      }
      for (const link of Object.values(linked))
        await channels.query(
          "INSERT INTO channel_seller_market_evidence_subjects (subject,connection_id,account_id,created_at) VALUES ($1,$2,$3,now())",
          link,
        );
      await channels.query(
        "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id,closed_at) VALUES ('acc_closed',now()),('acc_open',NULL)",
      );

      const ts = (db = inc, c = otherControl) =>
        leased(c, "evidence-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "evidence-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      const reached = async (db: PgQueryable) => (await checkpoints(db)).map(({ owner: _, ...row }) => row);
      async function parity() {
        expect(await evidence(native)).toEqual(await evidence(inc));
        expect(await reached(native)).toEqual(await reached(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      let there: string[] = [];
      /** The captures there are, once the ones of the requests `gone` went and `added` came. */
      const captures = async (added: readonly string[], gone: readonly string[] = []) => {
        there = [...there.filter((row) => !gone.includes(row.split(" ")[0]!)), ...added].sort();
        expect(await captured(native)).toEqual(there);
      };
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settled = (step: string) =>
        step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = () =>
        leased(otherControl, "evidence-incumbent", (ctx) => syncProjectionGroup(incumbent(inc, sources), ctx)).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      const lost = async (key: string) => {
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      const unapplied = async () => ({ evidence: await evidence(native), reached: await reached(native) });

      await withProbe(config, passwords, async (probe) => {
        const run = async (tag: string) => {
          note(tag, await probe());
          await ts();
          await parity();
        };
        await run("empty");

        for (const [fact] of admissions) await append("channels", fact);
        await run("a");
        await captures(admissions.flatMap(([, added]) => added));
        console.info("a: every admission is kept or left out alike");

        // A withdrawal deletes what was recorded until then and keeps it out
        // from then on. What is recorded later is kept, and the latest
        // withdrawal stands.
        const mine = " 101 acc_withdrawn chn_withdrawn 1 1";
        await append("channels", admitted("req_w1", subjects.withdrawn));
        await run("w-admitted");
        await captures(["req_w1" + mine]);
        const left = await append("channels", withdrawal({ subject: subjects.withdrawn }, "withdrawn"));
        /** Records a fact this long after another of its source. */
        const recorded = (source: Source, fact: { eventId: string }, after: string, other: { eventId: string }) =>
          sources[source].query(
            "UPDATE event_store_events SET recorded_at=(SELECT recorded_at FROM event_store_events WHERE event_id=$2)+$3::interval WHERE event_id=$1",
            [fact.eventId, other.eventId, after],
          );
        const withdrawnAnd = async (fact: Fact, after: string) =>
          recorded("channels", await append("channels", fact), after, left);
        await withdrawnAnd(admitted("req_w2", subjects.withdrawn), "0");
        await withdrawnAnd(admitted("req_w3", subjects.withdrawn), "1 millisecond");
        await withdrawnAnd(withdrawal({ subject: subjects.withdrawn }, "withdrawn_before"), "-1 hour");
        await withdrawnAnd(withdrawal({ subject: "nobody's" }, "withdrawn_nobody"), "0");
        await run("w");
        await captures(["req_w3" + mine], ["req_w1"]);

        // A closed account's captures go, and none come back.
        const closure = await append("identity", closed("account-acc_gone"));
        await recorded("identity", await append("identity", closed("account-acc_gone")), "-1 hour", closure);
        await append("identity", closed("account-acc_never"));
        await run("c");
        await captures([], ["req_gone"]);
        await append("channels", admitted("req_gone_again", subjects.gone));
        await run("c-after");
        await captures([]);
        console.info("w, c: withdrawals and closures delete, and keep out");

        // Channels is asked only about evidence that nothing else keeps out.
        await append("channels", admitted("req_old_again", subjects.a, { capturedAt: ago(181 * day) }));
        await append("channels", admitted("req_name_again", "acc_a"));
        await withdrawnAnd(admitted("req_w4", subjects.withdrawn), "0");
        note("q", await probe({ alone: true }));
        await ts();
        await parity();
        await captures([]);
        // Evidence whose seller cannot be looked up waits for Channels.
        await append("channels", admitted("req_u", subjects.a));
        const waiting = await unapplied();
        note("u", await probe({ alone: true }));
        expect(await unapplied()).toEqual(waiting);
        expect((await quarantine(native)).poison).toEqual([]);
        await run("u-available");
        await captures(["req_u 101 acc_a chn_a 1 1"]);
        console.info("q, u: what is asked of Channels, and what waits for it");

        // Hand every leased checkpoint to the incumbent on the native target and back.
        const owned = async (by: string) =>
          (await checkpoints(native)).filter((c) => c.owner === by).map((c) => String(c.checkpoint_key).split(":")[1]);
        await append("channels", admitted("req_b", subjects.a));
        note("b-incumbent", String((await ts(native, control)).processed));
        note("b-incumbent-owns", (await owned("evidence-incumbent")).join());
        await append("identity", closed("account-acc_b1"));
        note("b-native", await probe());
        note("b-native-owns", (await owned("evidence-native")).join());
        await ts();
        await parity();
        await captures(["req_b 101 acc_a chn_a 1 1"]);
        console.info("b: handback to the incumbent and back on one fenced target");

        // Another worker's lease keeps a pass away, and of two workers at once one applies.
        await append("identity", closed("account-acc_pair"));
        await leased(control, "evidence-other", async () => {
          note("x", await probe());
        });
        const pair = await Promise.all([probe(), probe({ second: true })]);
        expect(pair.filter((receipt) => / 2\d+:1:0$/u.test(receipt))).toHaveLength(1);
        expect(pair.filter((receipt) => /^contended$| 2\d+:0:0$/u.test(receipt))).toHaveLength(1);
        await ts();
        await parity();
        console.info("x: one worker at a time");

        const until = async (what: string, state: () => Promise<boolean>) => {
          for (let waited = 0; !(await state()); waited++) {
            if (waited > 1500) throw new Error(what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const sessions = (state: string) =>
          all(pools.admin, `SELECT 1 FROM pg_stat_activity WHERE usename='evidence_target_writer' AND ${state}`);
        // A pass that dies between a capture and its sales leaves neither. The
        // next one waits until the lease of the dead pass runs out.
        await append("channels", admitted("req_killed", subjects.a));
        const kept = await unapplied();
        const held = await native.connect();
        try {
          await held.query("BEGIN");
          await held.query("LOCK TABLE pricing_seller_market_sales IN SHARE MODE");
          const killed = new AbortController();
          const pass = probe({}, killed.signal);
          await until(
            "the native pass never waited",
            async () => (await sessions("wait_event_type='Lock'")).length > 0,
          );
          killed.abort();
          note("k-killed", await pass);
        } finally {
          await held.query("ROLLBACK");
          held.release();
        }
        await until("the killed pass kept its session", async () => (await sessions("true")).length === 0);
        expect(await unapplied()).toEqual(kept);
        note("k-leased", await probe({ second: true }));
        await control.query(
          "UPDATE platform_control_leases SET expires_at=now()-interval '1 second' WHERE lease_name=$1",
          [leaseName],
        );
        await run("k");
        await captures(["req_killed 101 acc_a chn_a 1 1"]);
        console.info("k: a pass that dies leaves nothing behind");

        // The ledger write after the rows fails: they roll back with it.
        await append("channels", admitted("req_ledger", subjects.a));
        const unrecorded = await unapplied();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await unapplied()).toEqual(unrecorded);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await run("j");
        await captures(["req_ledger 101 acc_a chn_a 1 1"]);
        console.info("j: the rows commit only with their fact's ledger row");

        // Seller a ends one connection, and Channels forgets whose evidence it
        // read. A lost recovery marker on one member replays both over the kept
        // rows: what is gone comes back as it was, unless it was that evidence.
        await channels.query("DELETE FROM channel_seller_market_evidence_subjects WHERE subject=$1", [
          subjects.leaving,
        ]);
        const standing = Object.entries(await evidence(native)).map(([table, rows]) => [
          table,
          rows.filter((row) => row.request_id !== "req_leaving"),
        ]);
        const remove = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM pricing_seller_market_captures WHERE request_id IN ('req_1','req_leaving')");
        };
        await remove();
        await lost(keys[1]!);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        await captures([], ["req_leaving"]);
        expect(await evidence(native)).toEqual(Object.fromEntries(standing));
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        // An operator's rebuild replays even a current group over its rows.
        await remove();
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "evidence-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await evidence(native)).toEqual(Object.fromEntries(standing));
        note("g-after", await probe());
        console.info("f, g: a replay and an operator's rebuild keep every row");

        // Values the native runner does not evaluate stall its member without
        // writing, and the incumbent applies each on handback.
        const stalled: (readonly [event: string, path: readonly string[], mended: unknown])[] = [];
        for (const [member, path, value, mended] of unread) {
          const state = async () => ({ evidence: await evidence(native), quarantine: await quarantine(native) });
          const unmoved = await state();
          const { eventId, globalPosition } = await append(
            "channels",
            // A card of its own, whose asks no other read replaces.
            placed(read("req_s_" + member, 0, [product(101, { catalogItemId: "cat_s_" + member })]), path, value),
          );
          const position = Number(globalPosition);
          stalled.push([eventId, path, mended]);
          note("s-" + member, await probe());
          expect((await checkpoints(native)).find((c) => c.checkpoint_key === keys[0])?.pos).toBe(String(position - 1));
          expect((await ledger(native)).filter((l) => l.status === "transient")).toMatchObject([
            { projection_key: keys[0], global_position: String(position) },
          ]);
          expect(await state()).toEqual(unmoved);
          note("s-" + member + "-incumbent", String((await ts(native, control)).processed));
          await captures([`req_s_${member} 101 acc_a chn_a 1 ${member === "rows" ? 0 : 1}`]);
          expect((await probe()).startsWith("applied ")).toBe(true);
          await ts();
          await parity();
        }
        // A payload that is no object stalls either side until its source is mended.
        const spoiled = await append("channels", admitted("req_spoiled", subjects.a));
        const each = (payload: string) =>
          channels.query(`UPDATE event_store_events SET payload=${payload} WHERE event_id=$1`, [spoiled.eventId]);
        await each("to_jsonb(payload::text)");
        note("s-data", await probe());
        note(
          "s-data-incumbent",
          await ts().then(
            () => "applied",
            () => "stalled",
          ),
        );
        await each("(payload#>>'{}')::jsonb");
        await run("s-data-mended");
        await captures(["req_spoiled 101 acc_a chn_a 1 1"]);
        console.info("s: what the native runner does not evaluate stalls it and hands back");

        // Closures that name no account quarantine their streams while others keep moving.
        await append("identity", closed("user-usr_1"));
        await append("identity", closed("account-"));
        await append("identity", closed("account-acc_open"));
        await run("e");
        await captures([], ["req_open"]);
        const blocked = async (key: string) =>
          (await quarantine(native)).blocked
            .filter((stream) => stream.projection_key === key)
            .map((stream) => `${String(stream.stream_id)}:${String(stream.deferred_event_count)}`);
        note("e-blocked", (await blocked(keys[1]!)).join());

        // What the handler throws on and what a table refuses quarantines its
        // stream, with what is behind it, and holds the member after it back.
        for (const fact of refused) await append("channels", fact);
        await append("channels", admitted("req_behind", subjects.a, {}, "bad_products"));
        await append("channels", admitted("req_other", subjects.a));
        await append("identity", closed("account-acc_b"));
        await run("d");
        await captures(["req_other 101 acc_a chn_a 1 1"]);
        const deferred = (stream: string) => (stream === evidenceStream("bad_products") ? 1 : 0);
        expect((await blocked(keys[0]!)).sort()).toEqual(
          refused.map(([, , stream]) => `${stream}:${deferred(stream)}`).sort(),
        );
        const retry = async (tag: string, streamId: string) => {
          note(tag, await probe({ retry: streamId, checkpoint: keys[0]! }));
          const { state } = await leased(otherControl, "evidence-incumbent", (ctx) =>
            incumbent(inc, sources)
              .subscriptionRunners.find((r) => r.checkpointKey === keys[0])!
              .retryBlockedStream(streamId, ctx),
          );
          note(tag + "-incumbent", String(state));
          await parity();
        };
        await retry("r-products", evidenceStream("bad_products"));
        await captures([]);
        // The products are corrected: a retry keeps them and the admission behind them.
        await channels.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{products}',$2::jsonb) WHERE stream_id=$1 AND stream_version=1",
          [evidenceStream("bad_products"), JSON.stringify([product(101)])],
        );
        await retry("r-corrected", evidenceStream("bad_products"));
        await captures(["bad_products 101 acc_a chn_a 1 1", "req_behind 101 acc_a chn_a 1 1"]);
        await retry("r-none", evidenceStream("req_1"));
        note("r-foreign", await probe({ retry: evidenceStream("bad_subject"), checkpoint: "other:channels:v1" }));
        console.info("e, d, r: throws and refusals quarantine the same streams; a retry keeps what waited");

        // A lost marker with blocked streams in the history. The native replay
        // stops at the first value it does not evaluate until those are mended.
        // Then neither side completes its rebuild.
        await lost(keys[0]!);
        note("h-stalled", await recoverUntilSettled(probe));
        for (const [event, path, mended] of stalled)
          await channels.query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,$2::text[],$3::jsonb) WHERE event_id=$1",
            [event, path, JSON.stringify(mended)],
          );
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        note("h-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        // A replay runs both members, so the closure that was held back is applied.
        await captures([], ["req_2", "req_n_seller"]);
        console.info("h: a replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, in the group's order.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 1027:27:0 0:0:0",
        "w-admitted=applied 1028:1:0 0:0:0",
        "w=applied 1033:5:0 0:0:0",
        "c=applied 1033:0:0 2003:3:0",
        "c-after=applied 1034:1:0 2003:0:0",
        "q=applied 1037:3:0 2003:0:0",
        "u=page refused",
        "u-available=applied 1038:1:0 2003:0:0",
        "b-incumbent=1",
        "b-incumbent-owns=channels",
        "b-native=applied 1039:0:0 2004:1:0",
        "b-native-owns=identity",
        "x=contended",
        "k-killed=killed",
        "k-leased=contended",
        "k=applied 1040:1:0 2005:0:0",
        "j-refused=page refused",
        "j=applied 1041:1:0 2005:0:0",
        "f-steps=reset,completed 1041:41:0 2005:5:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "g-steps=reset,completed 1041:41:0 2005:5:0",
        "g-after=applied 1041:0:0 2005:0:0",
        "s-capturedAt=page refused",
        "s-capturedAt-incumbent=1",
        "s-catalogItemId=page refused",
        "s-catalogItemId-incumbent=1",
        "s-coverage=page refused",
        "s-coverage-incumbent=1",
        "s-rows=page refused",
        "s-rows-incumbent=1",
        "s-language=page refused",
        "s-language-incumbent=1",
        "s-printing of all=page refused",
        "s-printing of all-incumbent=1",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-data-mended=applied 1048:1:0 2005:0:0",
        "e=applied 1048:0:0 2008:3:2",
        "e-blocked=identity.account-:0,identity.user-usr_1:0",
        "d=applied 1083:35:33",
        "r-products=still blocked",
        "r-products-incumbent=still-blocked",
        "r-corrected=resolved",
        "r-corrected-incumbent=resolved",
        "r-none=already resolved",
        "r-none-incumbent=already-resolved",
        "r-foreign=retry refused",
        "h-stalled=reset,recovery database error",
        "h-steps=recovery stalled",
        `h-incumbent=Projection group 'pricing.${projection}' cannot complete rebuild with blocked streams.`,
        'h-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
