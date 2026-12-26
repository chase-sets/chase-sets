import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as channels } from "../../../index";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import type { ChannelPublicationResult } from "../../publication-port/domain/contracts";
import type { EnqueueOutboundOperation } from "../domain/contracts";

const name = "channels_outbound_operations_runner_parity";
const roles = ["outbound_target_writer", "outbound_lease_writer"] as const;
const schemas = ["outbound_native", "outbound_control", "outbound_incumbent"] as const;

function configuration() {
  const url = process.env.CHANNELS_OUTBOUND_OPERATIONS_RUNNER_URL,
    marker = process.env.CHANNELS_OUTBOUND_OPERATIONS_RUNNER_MARKER,
    binary = process.env.CHANNELS_OUTBOUND_OPERATIONS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_OUTBOUND_OPERATIONS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_outbound_operations_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_outbound_operations_runner_parity$/u.test(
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
    throw new Error("invalid channels outbound operations runner fixture");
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
          [name, "channels-outbound-operations-runner-parity:" + marker, roles, major],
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
  const [native, control, inc] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const target of [native, inc]) await bootstrapContextDatabase(channels, target);
  await control.query(platformControlPlaneSchemaSql);
  // Reads of every table, and writes to what a claim, a settlement, the health it reads and the link it tells change.
  await native.query(`GRANT SELECT ON ALL TABLES IN SCHEMA outbound_native TO outbound_target_writer;
        GRANT UPDATE ON platform_policy_documents TO outbound_target_writer;
        GRANT UPDATE,DELETE ON channel_outbound_operations TO outbound_target_writer;
        GRANT UPDATE ON channel_outbound_lanes TO outbound_target_writer;
        GRANT INSERT,UPDATE ON channel_provider_rate_state,channel_connection_health,channel_connection_attention TO outbound_target_writer;
        GRANT INSERT ON channels_channel_publication_operations,event_store_events TO outbound_target_writer;
        GRANT INSERT,UPDATE ON event_store_streams TO outbound_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO outbound_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO outbound_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO outbound_lease_writer`);
  return { native, inc, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/u;
/** Times become whether they are set; the order and length of what happened between them is compared apart. */
function timeless(value: unknown, key = ""): unknown {
  if (value instanceof Date) return "time";
  if (typeof value === "string" && (ISO.test(value) || /(_at|_until|_instant|At|Until)$/u.test(key))) return "time";
  if (Array.isArray(value)) return value.map((item) => timeless(item));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, timeless(v, k)]));
  return value;
}
const rows = async (db: PgQueryable, table: string, order: string) =>
  timeless(await all(db, `SELECT row_to_json(t)::jsonb AS row FROM ${table} t ORDER BY ${order}`)) as unknown[];

// The claim, attempt and end of each operation, with the intervals between them in place of their instants.
const operations = (db: PgQueryable) =>
  all(
    db,
    `SELECT operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,listing_revision,
        source_desired_state_sequence,payload::text AS payload,payload_digest,status,revision,attempt_id IS NOT NULL AS attempted,
        claim_generation,claimant_kind,claim_owner_id,reservation_id,
        round(extract(epoch FROM claimed_until-first_claimed_at)*1000) AS claim_ms,attempt_count,
        round(extract(epoch FROM next_attempt_at-first_claimed_at)) AS due_s,next_attempt_at<=enqueued_at AS due_at_enqueue,
        last_rejection_code,terminal_reason,link_write_state,source_event_id,source_stream_id,source_stream_version,
        source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at,first_claimed_at IS NOT NULL AS claimed,
        terminal_at-first_claimed_at < interval '30 seconds' AS ended_soon
      FROM channel_outbound_operations ORDER BY operation_id`,
  );
// Every column of the target's events but their ids and when they were recorded.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted
        FROM event_store_events WHERE event_id NOT LIKE 'evt\\_seed%' ORDER BY global_position`,
  ).then((found) => timeless(found));
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
async function tables(db: PgQueryable) {
  return all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  ).then((found) => found.map(({ name }) => String(name)));
}
// The row count of every table: a pass that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  return all(
    db,
    (await tables(db)).map((t) => `SELECT '${t}' AS name,count(*)::int AS count FROM "${t}"`).join(" UNION ALL "),
  );
}

type Answers = Record<string, ChannelPublicationResult>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: { owner: string; answers: Answers }) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-outbound-operations-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
        return u.href;
      });
      const probe = async (input: { owner: string; answers: Answers }) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("channels outbound operations probe exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid probe receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ owner: "worker:lane", answers: {} })).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "claims inline outbound work and settles each answer natively as processNextInlineOperation does, with the incumbent's rows, link facts and holds",
  async () => {
    if (!config) throw new Error("missing channels outbound operations runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const services = channels.createServices(createProjectionAwarePool(inc), {
        channelSaleRecorder: async () => {
          throw new Error("Unexpected sale authoring");
        },
      });
      const owned = await tables(inc);
      /** Empties both targets, so each case starts from what it seeds alone. */
      const reset = async () => {
        for (const schema of ["outbound_native", "outbound_incumbent"])
          await pools.admin.query(
            "TRUNCATE " + owned.map((t) => schema + '."' + t + '"').join(",") + " RESTART IDENTITY",
          );
      };
      /** Copies what the incumbent's schema holds into the native one, row for row. */
      const mirror = async () =>
        withPgTransaction(pools.admin, async (db) => {
          // Rows go over as stored, so their foreign keys are not checked again.
          await db.query("SET LOCAL session_replication_role = replica");
          for (const t of owned) {
            const [{ columns }] = (await all(
              db,
              "SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) AS columns FROM pg_attribute WHERE attrelid=('outbound_incumbent.' || quote_ident($1))::regclass AND attnum>0 AND NOT attisdropped AND attgenerated=''",
              [t],
            )) as [{ columns: string }];
            await db.query(
              "INSERT INTO outbound_native." +
                JSON.stringify(t) +
                " (" +
                columns +
                ") OVERRIDING SYSTEM VALUE SELECT " +
                columns +
                " FROM outbound_incumbent." +
                JSON.stringify(t),
            );
          }
          await db.query(
            "SELECT setval('outbound_native.event_store_events_global_position_seq', (SELECT last_value FROM outbound_incumbent.event_store_events_global_position_seq), (SELECT is_called FROM outbound_incumbent.event_store_events_global_position_seq))",
          );
        });
      const seeded = "2026-12-01T08:00:00.000Z";
      let facts = 0;
      /** Adds a fact to a stream, as its writer does. */
      const say = async (stream: string, kind: string, account: string, data: Record<string, unknown>) => {
        const event = "evt_seed_" + String(++facts).padStart(5, "0");
        const found = await all(
          inc,
          `WITH head AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1,1,$5)
              ON CONFLICT (stream_id) DO UPDATE SET current_version=event_store_streams.current_version+1 RETURNING current_version)
            INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
            SELECT $2,$1,current_version,'tnt_parity','channels',regexp_replace($1,'-[^-]*$',''),$3,$4::text::jsonb,$5,$5,'usr_seller',$6 FROM head
            RETURNING stream_version,global_position::text AS position`,
          [stream, event, kind, JSON.stringify(data), seeded, account],
        );
        return { event, version: Number(found[0]!.stream_version), position: String(found[0]!.position) };
      };
      /** An eBay connection and its lifecycle facts. */
      const connect = async (id: string, status = "active", environment = "sandbox") => {
        const account = "acc_" + id;
        const stream = "channels.connection-" + id;
        await say(stream, "channels.connection.connected", account, {
          connectionId: id,
          accountId: account,
          providerKey: "ebay",
          environment,
          createdAt: seeded,
        });
        await say(stream, "channels.connection.activated", account, {
          connectionId: id,
          credentialReference: null,
          bindings: [{ storageLocationId: "loc_1", revision: 1 }],
        });
        await inc.query(
          "INSERT INTO channel_connections VALUES ($1,$2,'ebay',$3,$4,$5::text,$5::timestamptz,NULL,$6::text::jsonb,$5::timestamptz,2)",
          [id, account, environment, status, seeded, JSON.stringify([{ storageLocationId: "loc_1", revision: 1 }])],
        );
      };
      /** A desired state for one listing and the operation the reaction enqueues for it. */
      const desire = async (
        connection: string,
        listing: string,
        options: { kind?: "publish" | "update" | "delist"; account?: string; sequence?: number } = {},
      ) => {
        const kind = options.kind ?? "publish";
        const channelListingId = "cl_" + listing;
        const stream = "channels.channel-listing-" + channelListingId;
        const common = {
          connectionId: connection,
          channelListingId,
          listingId: listing,
          listingRevision: 7,
          desiredStateSequence: options.sequence ?? 1,
          desiredStateHash: String(options.sequence ?? 1).padStart(64, "0"),
        };
        const draft = {
          channelListingId,
          listingRevision: 7,
          title: "Title " + listing,
          description: "Description",
          categoryKey: "183454",
          conditionKey: "NEW",
          price: { amountMinor: 100, currency: "USD" },
          quantity: 3,
          attributes: [],
        };
        const delist = {
          channelListingId,
          listingRevision: 7,
          lastPublishedPrice: { amountMinor: 100, currency: "USD" },
          lastPublishedQuantity: 1,
          delistReasons: ["listing-not-active"],
        };
        const data = kind === "delist" ? { ...common, intent: kind, delist } : { ...common, intent: kind, draft };
        const fact = await say(
          stream,
          "channels.channel-listing.desired-state-changed",
          options.account ?? "acc_" + connection,
          data,
        );
        const input: EnqueueOutboundOperation = {
          ...common,
          operationKind: kind,
          payload: kind === "delist" ? { kind: "delist", delist } : { kind: "draft", draft },
          envelope: {
            sourceEventId: fact.event,
            sourceStreamId: stream,
            sourceStreamVersion: fact.version,
            sourceGlobalPosition: fact.position as EnqueueOutboundOperation["envelope"]["sourceGlobalPosition"],
            sourceOccurredAt: seeded,
          },
        };
        const enqueued = await services.outboundSync.enqueueDesiredState(input);
        if (!enqueued) throw new Error("missing-fixture-operation");
        return enqueued.operationId;
      };
      const registry = (answers: Answers) => {
        const answer = async (channelListingId: string) => {
          const given = answers[channelListingId];
          if (!given) throw new Error("no answer");
          return given;
        };
        return createChannelProviderRegistry([
          {
            identity: { providerKey: "ebay", environment: "sandbox" },
            setup: {
              providerKey: "ebay",
              environment: "sandbox",
              requirements: { credential: "not-required", requiredPolicyKeys: [], binding: "one-or-more-current" },
            },
            publication: {
              execution: "inline",
              publishListing: async (input) => answer(input.draft.channelListingId),
              updatePriceQuantity: async (input) => answer(input.channelListingId),
              delistListing: async (input) => answer(input.channelListingId),
              fetchChannelState: async () => ({
                kind: "complete",
                items: [],
                collectedCount: 0,
                authorityTotal: 0,
                pageCount: 1,
              }),
              fetchSales: async () => ({
                kind: "complete",
                lines: [],
                collectedCount: 0,
                authorityTotal: 0,
                pageCount: 1,
              }),
            },
          },
        ]);
      };
      async function parity() {
        expect(await operations(native)).toEqual(await operations(inc));
        for (const [table, order] of [
          ["channel_outbound_lanes", "connection_id,channel_listing_id"],
          ["channel_provider_rate_state", "provider_key,environment"],
          ["channels_channel_publication_operations", "operation_id"],
          ["channel_connection_health", "connection_id"],
          ["channel_connection_attention", "connection_id,reason_code,reason_generation"],
        ] as const)
          expect(await rows(native, table, order)).toEqual(await rows(inc, table, order));
        expect(await events(native)).toEqual(await events(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The kinds of the facts appended since the last look.
      let seen = 0;
      const news = async () => {
        const kinds = (
          await all(
            native,
            "SELECT event_type FROM event_store_events WHERE event_id NOT LIKE 'evt\\_seed%' ORDER BY global_position",
          )
        ).map((row) => String(row.event_type).replace(/^channels\.channel-listing\./u, ""));
        const fresh = kinds.slice(seen);
        seen = kinds.length;
        return fresh.join(",") || "none";
      };
      /** What each side's pass said, and what the native side left. */
      const summary = async () =>
        (
          await all(
            native,
            "SELECT channel_listing_id,status,attempt_count,coalesce(terminal_reason,last_rejection_code,'') AS why,link_write_state FROM channel_outbound_operations ORDER BY 1",
          )
        )
          .map(
            (row) =>
              `${String(row.channel_listing_id)} ${String(row.status)} ${String(row.attempt_count)} ${String(row.why)} ${String(row.link_write_state)}`,
          )
          .join("; ");
      const receipts: string[] = [];
      await withProbe(config, passwords, async (probe) => {
        const owner = "parity-worker:job:channels.outbound-operations.lane-1";
        const both = async (label: string, answers: Answers) => {
          const said = await probe({ owner, answers });
          // A pass that did not run (a refused lease or database under load) names itself here,
          // before the row comparison would report it as a difference.
          if (!said.startsWith("ran ")) throw new Error(`${label}: native pass said ${said}`);
          const told = await services.outboundSync.processNextInlineOperation({
            registry: registry(answers),
            claimOwnerId: owner,
          });
          await parity();
          receipts.push(`${label}=${said} | ${told} | ${await summary()} | ${await news()}`);
        };
        const success = (listing: string): ChannelPublicationResult => ({
          kind: "succeeded",
          externalListingId: "ext_" + listing,
          externalOfferId: "offer_" + listing,
        });
        const refusal = (code: string) => ({ kind: "rejected", code }) as ChannelPublicationResult;

        // a: a publication the channel takes is recorded on its link, which composes its next state.
        await reset();
        seen = 0;
        await connect("a");
        await desire("a", "a1");
        await mirror();
        await both("a-published", { cl_a1: success("a1") });
        // A second pass finds nothing due.
        await both("a-again", {});

        // b: refusals that may pass later wait their backoff; the others end the operation on its link.
        await reset();
        seen = 0;
        await connect("b");
        await desire("b", "b1");
        await desire("b", "b2");
        await desire("b", "b3");
        await mirror();
        await both("b-refused", {
          cl_b1: refusal("provider-unavailable"),
          cl_b2: refusal("validation"),
          cl_b3: refusal("conflict"),
        });

        // c: a refusal for the rate limit also throttles the provider.
        await reset();
        seen = 0;
        await connect("c");
        await desire("c", "c1");
        await desire("c", "c2", { kind: "update" });
        await mirror();
        await both("c-limited", { cl_c1: refusal("rate-limited"), cl_c2: success("c2") });
        await both("c-throttled", { cl_c1: success("c1") });

        // d: no answer ends the operation as unknown and stops its listing's lane.
        await reset();
        seen = 0;
        await connect("d");
        await desire("d", "d1");
        await desire("d", "d2", { kind: "delist" });
        await mirror();
        await both("d-unknown", { cl_d2: success("d2") });

        // e: the last attempt the budget allows ends as exhausted.
        await reset();
        seen = 0;
        await connect("e");
        await desire("e", "e1");
        await inc.query("UPDATE channel_outbound_operations SET attempt_count=49");
        await mirror();
        await both("e-exhausted", { cl_e1: refusal("provider-unavailable") });

        // f: a link whose fact is no longer its connection's account's refuses the outcome.
        await reset();
        seen = 0;
        await connect("f");
        await desire("f", "f1", { account: "acc_other" });
        await mirror();
        await both("f-refused-link", { cl_f1: success("f1") });

        // g: a paused connection's work stays; a production one this worker cannot serve is blocked.
        await reset();
        seen = 0;
        await connect("g", "paused");
        await connect("h", "active", "production");
        await desire("g", "g1");
        await desire("h", "h1");
        await mirror();
        await both("g-held", { cl_g1: success("g1"), cl_h1: success("h1") });
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

const RECEIPTS: string[] = [
  "a-published=ran 1 1 1 blocked 0 | 1 | cl_a1 succeeded 1  applied | publication-recorded",
  "a-again=ran 0 0 0 blocked 0 | 0 | cl_a1 succeeded 1  applied | none",
  "b-refused=ran 3 3 3 blocked 0 | 3 | cl_b1 pending 1 provider-unavailable pending; cl_b2 failed 1 validation applied; cl_b3 failed 1 conflict applied | publication-recorded,publication-recorded",
  "c-limited=ran 2 2 2 blocked 0 | 2 | cl_c1 pending 1 rate-limited pending; cl_c2 succeeded 1  applied | publication-recorded",
  "c-throttled=ran 0 0 0 blocked 0 | 0 | cl_c1 pending 1 rate-limited pending; cl_c2 succeeded 1  applied | none",
  "d-unknown=ran 2 2 2 blocked 0 | 2 | cl_d1 failed 1 outcome-unknown applied; cl_d2 succeeded 1  applied | publication-recorded,publication-recorded",
  "e-exhausted=ran 1 1 1 blocked 0 | 1 | cl_e1 failed 50 attempts-exhausted applied | publication-recorded",
  "f-refused-link=ran 1 1 1 blocked 0 | 1 | cl_f1 succeeded 1  link-write-refused | none",
  "g-held=ran 0 0 0 blocked 1 | 1 | cl_g1 pending 0  pending; cl_h1 failed 0 provider-descriptor-unregistered pending | none",
];
