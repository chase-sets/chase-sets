import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as discoveryModule } from "../../../index";
import { createDiscoverySearchEmbeddingEnrichmentRunners } from "../../../support/runtime-support/worker-jobs";
import { createVoyageEmbeddingProvider, VoyageEmbeddingProviderError } from "../integrations/voyage-embedding-provider";
import { fixtureCaPath } from "./native-suggestion-probe.test-support";

const name = "discovery_embedding_enrichment_runner_parity";
const job = "discovery.search-embedding-enrichment";
const intervalMs = 3_600_000;
const apiKey = "pa-embedding-enrichment-fixture";
const model = "voyage-4-lite";
const roles = ["embedding_enrichment_target_writer", "embedding_enrichment_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. `vector` is in the first, as a deployed database keeps it. */
const schemas = [
  "public",
  "embedding_enrichment_control",
  "embedding_enrichment_incumbent",
  "incumbent_control",
] as const;

/** Few milliseconds between attempts; a test that needs other settings names them. */
const settings = {
  batchSize: 128,
  timeoutMs: 5_000,
  maxAttempts: 4,
  retryBackoffBaseMs: 20,
  retryBackoffMaxMs: 50,
};
type Settings = typeof settings & Readonly<{ interval: number }>;

function configuration() {
  const url = process.env.EMBEDDING_ENRICHMENT_RUNNER_URL,
    marker = process.env.EMBEDDING_ENRICHMENT_RUNNER_MARKER,
    binary = process.env.EMBEDDING_ENRICHMENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.EMBEDDING_ENRICHMENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/discovery_embedding_enrichment_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/discovery_embedding_enrichment_runner_parity$/u.test(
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
    throw new Error("invalid embedding enrichment runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const path = schema === "public" ? "public, pg_catalog" : schema + ", pg_catalog, public";
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [path]);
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

const TARGET_GRANTS = `GRANT SELECT ON discovery_search_items TO embedding_enrichment_target_writer;
  GRANT UPDATE (embedded_text_hash,search_embedding,embedding_model,embedding_updated_at) ON discovery_search_items TO embedding_enrichment_target_writer`;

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
          [name, "embedding-enrichment-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const extension of ["vector", "pg_trgm"]) await db.query(`CREATE EXTENSION ${extension} SCHEMA public`);
    for (const schema of schemas) if (schema !== "public") await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const [native, inc] = [pool("public"), pool("embedding_enrichment_incumbent")];
  const [control, otherControl] = [pool("embedding_enrichment_control"), pool("incumbent_control")];
  // The context's whole deployed schema, its migrations included. The incumbent's comes
  // first: its search path ends in `public`, where nothing of the same name may be yet.
  for (const target of [inc, native]) await bootstrapContextDatabase(discoveryModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON discovery_search_catalog_items TO embedding_enrichment_target_writer;
        ${TARGET_GRANTS}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO embedding_enrichment_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO embedding_enrichment_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

type Asked = Readonly<{
  method?: string;
  url?: string;
  authorization?: string;
  type?: string;
  length?: string;
  body: string;
}>;
type Answer = (response: ServerResponse, texts: string[]) => unknown;

/** Stands in for Voyage on this machine: it keeps what it was asked and answers as the test last said. */
async function startVoyage() {
  const asked: Asked[] = [];
  const times: number[] = [];
  let script: Answer[] = [];
  let next = 0;
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      const { authorization, "content-type": type, "content-length": length } = request.headers;
      asked.push({ method: request.method, url: request.url, authorization, type, length, body });
      times.push(performance.now());
      void script[Math.min(next++, script.length - 1)]!(response, (JSON.parse(body) as { input: string[] }).input);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/embeddings`,
    /** What was asked since the last look. */
    asked: () => asked.splice(0),
    /** The milliseconds between the requests since the last look. */
    gaps: () => {
      const seen = times.splice(0);
      return seen.slice(1).map((time, i) => time - seen[i]!);
    },
    /** One answer for each request, and the last for any more. */
    says: (...answers: Answer[]) => {
      script = answers;
      next = 0;
    },
    /** The same answers for the other runtime. */
    replays: () => {
      next = 0;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type Voyage = Awaited<ReturnType<typeof startVoyage>>;

/** Numbers of up to seventeen digits that depend on the text only. */
const vectorOf = (text: string) => {
  const seed = createHash("sha256").update(text).digest().readUInt32BE(0);
  return Array.from({ length: 1_024 }, (_, i) => Math.sin(seed + i) / 3);
};
type Entry = Record<string, unknown>;
const replies =
  (status: number, body: string, headers: Record<string, string> = {}): Answer =>
  (response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(body);
  };
/** A whole answer, or one with its entries or its usage changed. */
const embeds =
  (
    change: (entries: Entry[]) => unknown[] = (entries) => entries,
    usage: (tokens: number) => unknown = (tokens) => ({ total_tokens: tokens }),
  ): Answer =>
  (response, texts) => {
    const data = texts.map((text, index) => ({ object: "embedding", embedding: vectorOf(text), index }));
    const body = { object: "list", data: change(data), model, usage: usage(texts.join("").length) };
    return replies(200, JSON.stringify(body))(response, texts);
  };
const refuses = (status: number, headers?: Record<string, string>): Answer =>
  // Voyage's own words may quote the key or a text, and must reach no receipt.
  replies(status, JSON.stringify({ detail: `${apiKey} may not embed Charizard` }), headers);
const hangsUp: Answer = (response) => response.destroy();
const staysSilent: Answer = () => {};

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(
  target: PgTransactionalPool,
  control: PgTransactionalPool,
  voyage: Voyage,
  { interval, ...given }: Settings,
  log: (fields: Entry) => void,
) {
  const searchEmbeddingProvider = createVoyageEmbeddingProvider({ apiKey, model, endpoint: voyage.endpoint, ...given });
  const runners = createDiscoverySearchEmbeddingEnrichmentRunners({
    services: {
      discovery: discoveryModule.createServices(createProjectionAwarePool(target), { searchEmbeddingProvider }),
    },
    config: { discoverySearchEmbeddings: { model, batchSize: given.batchSize, intervalMs: interval } },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: (_message, fields) => log({ ...fields }), warn: () => {}, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

async function leased<T>(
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
  return result.acquired ? { done: result.result } : null;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column, vectors included, but when it was embedded, which must be just now.
const embedded = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(item)-'embedding_updated_at' AS item,
        embedding_updated_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM discovery_search_items AS item ORDER BY catalog_item_id`,
  );
// Each item, or how many there are, with + when this model embedded it, = when another did, ~ when only
// its text's hash is there and - when nothing is.
async function state(db: PgQueryable) {
  const items = await all(
    db,
    `SELECT catalog_item_id AS id,CASE WHEN embedding_updated_at IS NOT NULL AND embedding_model=$1 THEN '+'
        WHEN embedding_updated_at IS NOT NULL THEN '=' WHEN embedded_text_hash IS NOT NULL THEN '~' ELSE '-' END AS mark
        FROM discovery_search_items ORDER BY catalog_item_id`,
    [model],
  );
  const marked = (mark: string) => items.filter((item) => item.mark === mark).length;
  return items.length > 20
    ? ["+", "=", "~", "-"].map((mark) => `${marked(mark)}${mark}`).join(" ")
    : items.map(({ id, mark }) => `${String(id)}${String(mark)}`).join(" ");
}
// The row count of every table: a job that wrote anywhere else would show.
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
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type Probe = Readonly<{
  /** The native job, once, with the settings that differ. */
  run: (given?: Partial<Settings>) => Promise<string>;
  /** Ends every native process that runs, as a crash would. */
  crash: () => void;
}>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  voyage: Voyage,
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "embedding-enrichment-runner-"));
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
      const running = new Set<ChildProcess>();
      const run = async (given: Partial<Settings> = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 75_000,
          windowsHide: true,
        });
        running.add(proc);
        const said = { stdout: "", stderr: "" };
        for (const stream of ["stdout", "stderr"] as const)
          proc[stream].setEncoding("utf8").on("data", (chunk: string) => {
            said[stream] += chunk;
            if (said[stream].length > 512) proc.kill();
          });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            marker: config.marker,
            endpoint: voyage.endpoint,
            // The incumbent trims the key it is given too.
            apiKey: ` ${apiKey}\n`,
            model,
            interval: intervalMs,
            ...settings,
            ...given,
          }),
        );
        const ended = await done;
        running.delete(proc);
        expect(said.stderr).toBe("");
        if (!ended) return "gone";
        const receipt: unknown = JSON.parse(said.stdout);
        if (typeof receipt !== "string" || receipt.includes(apiKey) || receipt.includes("Charizard"))
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await run()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work({
        run,
        crash: () => {
          for (const proc of running) proc.kill("SIGKILL");
        },
      });
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Item = Readonly<{
  id: string;
  status?: string;
  title?: string;
  titles?: unknown;
  subtitle?: string | null;
  subtitles?: unknown;
  description?: string;
  descriptions?: unknown;
  categories?: unknown;
  fields?: string;
  aliases?: unknown;
}>;
const titled = (...ids: string[]): Item[] => ids.map((id) => ({ id, title: `Title ${id}` }));
/** As the search projection leaves an item whose text changed. */
const dropped = "search_embedding=NULL,embedding_model=NULL,embedding_updated_at=NULL";

async function put(db: PgQueryable, items: Item[]) {
  await db.query("DELETE FROM discovery_search_items");
  await db.query("DELETE FROM discovery_search_catalog_items");
  for (const item of items) {
    await db.query(
      `INSERT INTO discovery_search_items (catalog_item_id,status,title,title_i18n,subtitle,subtitle_i18n,description,description_i18n,category_names,field_values_text,updated_at)
        VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8::jsonb,$9::jsonb,$10,'2026-01-01')`,
      [
        item.id,
        item.status ?? "active",
        item.title ?? "",
        JSON.stringify(item.titles === undefined ? { defaultLocale: "en", values: {} } : item.titles),
        item.subtitle ?? null,
        item.subtitles === undefined ? null : JSON.stringify(item.subtitles),
        item.description ?? "",
        JSON.stringify(item.descriptions === undefined ? { defaultLocale: "en", values: {} } : item.descriptions),
        JSON.stringify(item.categories === undefined ? [] : item.categories),
        item.fields ?? "",
      ],
    );
    // An item without its source row has no aliases.
    if (item.aliases !== undefined)
      await db.query(
        "INSERT INTO discovery_search_catalog_items (catalog_item_id,resolved_aliases) VALUES ($1,$2::jsonb)",
        [item.id, JSON.stringify(item.aliases)],
      );
  }
}

/** What the search projection's rebuild does to the table: a copy without vectors, each vector whose text is the same, and the swap. */
const rebuild = (db: PgTransactionalPool) =>
  withPgTransaction(db, async (tx) => {
    for (const sql of [
      "CREATE TABLE discovery_search_items_rebuild (LIKE discovery_search_items INCLUDING ALL)",
      "INSERT INTO discovery_search_items_rebuild SELECT * FROM discovery_search_items",
      `UPDATE discovery_search_items_rebuild SET ${dropped}`,
      "LOCK TABLE discovery_search_items IN ACCESS EXCLUSIVE MODE",
      `UPDATE discovery_search_items_rebuild AS shadow SET search_embedding=active.search_embedding,embedding_model=active.embedding_model,embedding_updated_at=active.embedding_updated_at
        FROM discovery_search_items AS active WHERE shadow.catalog_item_id=active.catalog_item_id
        AND shadow.embedded_text_hash IS NOT DISTINCT FROM active.embedded_text_hash AND active.search_embedding IS NOT NULL`,
      "ALTER TABLE discovery_search_items RENAME TO discovery_search_items_previous",
      "ALTER TABLE discovery_search_items_rebuild RENAME TO discovery_search_items",
      // The role that swaps them owns both in a deployed database.
      TARGET_GRANTS,
    ])
      await tx.query(sql);
  });

const config = configuration();
it.skipIf(!config)(
  "embeds search items natively with the incumbent's texts, requests, retries, refusals and handback",
  async () => {
    if (!config) throw new Error("missing embedding enrichment fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const voyage = await startVoyage();
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc];
      /** The tables of whoever asks now, for an answer that finds them changed. */
      let side = native;
      const items = async (...given: Item[]) => {
        for (const db of sides) await put(db, given);
      };
      const onBoth = async (sql: string) => {
        for (const db of sides) await db.query(sql);
      };

      const ts = async (given: Partial<Settings> = {}, db = inc, c = otherControl) => {
        const lines: Entry[] = [];
        const all = { ...settings, interval: intervalMs, ...given };
        const runner = incumbent(db, c, voyage, all, (fields) => lines.push(fields));
        try {
          const ran = await leased(c, "job:" + job, "embedding-enrichment-incumbent", () =>
            runner.runOnce({} as never),
          );
          if (!ran) return "contended";
          const [line] = lines;
          return line
            ? `processed ${String(line.processed)} embedded ${ran.done.processed} tokens ${String(line.totalTokens)}`
            : `embedded ${ran.done.processed}`;
        } catch (error) {
          return error instanceof VoyageEmbeddingProviderError
            ? `failed ${error.kind}${error.status ? " " + error.status : ""}`
            : "failed";
        }
      };
      async function parity() {
        const rows = await embedded(native);
        expect(rows).toEqual(await embedded(inc));
        for (const { recent } of rows) expect(recent).not.toBe(false);
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      const receipts: string[] = [];
      const note = (tag: string, ...parts: unknown[]) => {
        receipts.push(`${tag}=${parts.join(" | ")}`.trim());
        console.info(receipts.at(-1));
      };
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, voyage, async (probe) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(voyage.asked()).toEqual([]);
        // The native job and the incumbent's over the same items, each asking Voyage the same.
        const both = async (tag: string, given: Partial<Settings> = {}) => {
          voyage.replays();
          side = native;
          const ran = await probe.run(given);
          const asked = voyage.asked();
          voyage.replays();
          side = inc;
          const processed = await ts(given);
          expect(voyage.asked(), tag).toEqual(asked);
          for (const { body, ...request } of asked)
            expect(request).toEqual({
              method: "POST",
              url: "/v1/embeddings",
              authorization: `Bearer ${apiKey}`,
              type: "application/json",
              length: String(Buffer.byteLength(body)),
            });
          note(tag, ran, processed, asked.length, await state(native));
          await parity();
          return asked.map(({ body }) => (JSON.parse(body) as { input: string[] }).input);
        };
        const again = async (tag: string, given?: Partial<Settings>) => {
          await comeDue();
          return both(tag, given);
        };
        /** Where they differ, only the native job is asked. */
        const alone = async (tag: string, given: Partial<Settings> = {}) => {
          await comeDue();
          voyage.replays();
          side = native;
          const ran = await probe.run(given);
          const [due] = await all(
            control,
            "SELECT (extract(epoch FROM next_run_at-now())/5)::float8 AS fives FROM platform_scheduled_runners",
          );
          const wait = Math.ceil(Number(due!.fives)) * 5;
          note(tag, ran, voyage.asked().length, await state(native), wait > 5 ? `again in ${wait} s` : "again");
        };
        /** Brings the incumbent's tables to where the native ones are, and both schedules to a finished pass. */
        const level = async (tag: string) => {
          voyage.says(embeds());
          await comeDue();
          await ts();
          voyage.asked();
          await again(tag);
        };

        // One worker runs the job at a time, at most once in its interval, and only
        // that one asks Voyage. Nothing to embed is nothing to ask.
        voyage.says(embeds());
        note("a-contended", (await leased(control, "job:" + job, "another-worker", () => probe.run()))!.done);
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe.run({ interval: 60_000 }));
        expect(voyage.asked()).toEqual([]);
        await parity();
        console.info("a: schedule");

        // Every part of an item's text, in the order its hash is made of.
        const localized = (values: unknown) => ({ defaultLocale: "en", values });
        await items(
          {
            id: "b1",
            title: "Charizard",
            titles: localized({ ja: "リザードン", en: "Charizard", de: " Glurak " }),
            subtitle: "Base Set 4/102",
            subtitles: localized({ en: "Base Set 4/102" }),
            aliases: {
              ja: [{ aliasText: "リザードン" }],
              en: [{ aliasText: "Zard" }, { aliasText: 5 }, null, "x"],
              fr: "x",
            },
            categories: ["Pokémon", "Cards", 5, null, "Cards"],
            fields: "Rarity: Rare Holo",
            description: "A dragon.",
            descriptions: localized({ fr: "Un dragon.", en: "A dragon." }),
          },
          { id: "b2", title: "ピカチュウ ＶＭＡＸ", fields: "세트: 25주년", aliases: {} },
          { id: "b3", title: 'A "quoted" \\ title\nof\ttwo lines \u0001\u007f\u2028😀' },
          // Cut at 4000 characters, in the middle of those that take two units.
          {
            id: "b4",
            title: "Long",
            description: "é".repeat(3_990) + "😀".repeat(20),
            descriptions: localized({ ja: "竜".repeat(100) }),
          },
          { id: "b5" },
          {
            id: "b6",
            title: "Odd",
            titles: localized(["x"]),
            subtitles: "x",
            descriptions: [],
            categories: { a: 1 },
            aliases: ["x"],
          },
          {
            id: "b7",
            title: "Null",
            titles: null,
            subtitles: null,
            descriptions: null,
            categories: null,
            aliases: null,
          },
        );
        const [texts] = await again("b-texts");
        expect(texts![0]).toBe(
          [
            "title: Charizard | Glurak | リザードン",
            "subtitle: Base Set 4/102",
            "aliases: Zard | リザードン",
            "categories: Cards | Pokémon",
            "fields: Rarity: Rare Holo",
            "description: A dragon. | Un dragon.",
          ].join("\n"),
        );
        expect(texts![1]).toBe("title: ピカチュウ VMAX\nfields: 세트: 25주년");
        expect(texts![3]).toBe(`title: Long\ndescription: ${"é".repeat(3_990)}${"😀".repeat(10)}`);
        expect(texts!.slice(4)).toEqual(["", "title: Odd", "title: Null"]);
        await again("b-none");
        // Another model's vector is replaced: one is kept until then, and one whose text changed is not.
        await onBoth("UPDATE discovery_search_items SET embedding_model='voyage-3' WHERE catalog_item_id='b2'");
        await onBoth(
          "UPDATE discovery_search_items SET embedding_model='voyage-3',title='Odder' WHERE catalog_item_id='b6'",
        );
        voyage.says(refuses(401), embeds());
        await again("b-other-model");
        await again("b-other-model-kept");
        voyage.says(embeds());
        await again("b-other-model-replaced");
        await onBoth(
          `UPDATE discovery_search_items SET title='Charizard ex',embedded_text_hash='another',${dropped} WHERE catalog_item_id='b1'`,
        );
        await again("b-changed");
        console.info("b: texts");

        // A batch in the order of the items, and the next one from the first item left.
        await items(
          ...titled("c3", "c1", "c5", "c2", "c4"),
          { id: "c0", status: "draft" },
          { id: "c9", status: "archived" },
        );
        for (const tag of ["c-first", "c-second", "c-third", "c-none"]) await again(tag, { batchSize: 2 });
        console.info("c: batches");

        // Vectors in another order, unnumbered or numbered in part; tokens not told, in part, below none or in words.
        const numbered = (at: (i: number) => unknown) => (entries: Entry[]) =>
          entries.map((entry, i) => ({ ...entry, index: at(i) }));
        for (const [tag, answer] of [
          ["d-reversed", embeds((entries) => [...entries].reverse())],
          ["d-unnumbered", embeds(numbered(() => undefined))],
          ["d-part-number", embeds(numbered((i) => [2, 1.5, 0][i]))],
          ["d-same-number", embeds(numbered(() => 7))],
          [
            "d-whole",
            embeds((entries) =>
              entries.map((e, i) => ({
                ...e,
                embedding: vectorOf("").map((_, at) => (at === i ? 3 : at > 1_021 ? -0 : 1e-300)),
              })),
            ),
          ],
          ["d-no-tokens", embeds(undefined, () => undefined)],
          ["d-part-token", embeds(undefined, () => ({ total_tokens: 7.9 }))],
          ["d-minus-tokens", embeds(undefined, () => ({ total_tokens: -3 }))],
          ["d-worded-tokens", embeds(undefined, () => ({ total_tokens: "12" }))],
        ] as const) {
          await items(...titled("d1", "d2", "d3"));
          voyage.says(answer);
          await again(tag);
        }
        console.info("d: answers");

        // Voyage refuses, answers something else, hangs up or stays silent: no vector is
        // stored, and the next pass asks again. What may pass is asked again at once.
        await items(...titled("e1", "e2"));
        const first = (embedding: unknown) => embeds(([entry, ...rest]) => [{ ...entry, embedding }, ...rest]);
        for (const [tag, answer, given] of [
          ["e-unauthorized", refuses(401)],
          ["e-forbidden", refuses(403)],
          ["e-invalid", refuses(400)],
          ["e-null", replies(200, "null")],
          ["e-no-data", replies(200, "{}")],
          ["e-null-entry", replies(200, '{"data":[null,null]}')],
          ["e-too-few", embeds((entries) => entries.slice(1))],
          ["e-too-short", first(vectorOf("").slice(1))],
          ["e-worded", first(["1", ...vectorOf("").slice(1)])],
          ["e-no-direction", first(vectorOf("").map(() => 0))],
          ["e-too-long", first(vectorOf("").map(() => 1e200))],
          ["e-limited", refuses(429)],
          ["e-late", refuses(408)],
          ["e-down", refuses(503)],
          ["e-not-json", replies(200, "<html>")],
          ["e-hung-up", hangsUp],
          ["e-silent", staysSilent, { timeoutMs: 300, maxAttempts: 2 }],
        ] as [string, Answer, Partial<Settings>?][]) {
          voyage.says(answer);
          await again(tag, given);
        }
        voyage.says(refuses(500), replies(200, "<html>"), hangsUp, embeds());
        await again("e-answered-last");
        // Voyage may ask for longer than the job would wait.
        await items(...titled("e3"));
        voyage.says(refuses(429, { "retry-after": "1" }), embeds());
        voyage.gaps();
        await again("e-told-to-wait");
        const gaps = voyage.gaps();
        expect([gaps[0], gaps[2]].map((gap) => gap! > 990)).toEqual([true, true]);
        console.info("e: refused answers");

        // The incumbent sleeps as long as it is told to and follows a redirect. The native
        // job ends its pass, and is due again when Voyage asked for it or half a minute later.
        await items(...titled("f1"));
        const often = { interval: 1_000 };
        const until: Answer = (response, texts) =>
          refuses(503, { "retry-after": new Date(Date.now() + 90_000).toUTCString() })(response, texts);
        for (const [tag, answer, given] of [
          ["f-refused", refuses(401)],
          ["f-wait", refuses(429, { "retry-after": "120" })],
          ["f-wait-until", until],
          ["f-wait-too-long", refuses(429, { "retry-after": "999999" })],
          ["f-no-time-left", refuses(500), { retryBackoffBaseMs: 45_000, retryBackoffMaxMs: 45_000 }],
          ["f-moved", refuses(307, { location: "/v1/elsewhere" })],
          ["f-flood", replies(200, JSON.stringify({ data: "x".repeat(200_000) }))],
        ] as [string, Answer, Partial<Settings>?][]) {
          voyage.says(answer);
          await alone(tag, { ...often, ...given });
        }
        voyage.says(embeds());
        await alone("f-answered", often);
        await level("f-level");
        console.info("f: longer waits");

        // The item changes while its text is out: only a vector of the text it has is stored.
        const meanwhile =
          (change: (db: PgTransactionalPool) => unknown): Answer =>
          async (response, texts) => {
            await change(side);
            return embeds()(response, texts);
          };
        const changed = (sql: string) => meanwhile((db) => db.query(sql));
        for (const [tag, answer] of [
          [
            "g-changed",
            changed(
              `UPDATE discovery_search_items SET title='New',embedded_text_hash='new',${dropped} WHERE catalog_item_id='g2'`,
            ),
          ],
          [
            "g-embedded",
            changed(
              `UPDATE discovery_search_items SET search_embedding=array_fill(0.5,ARRAY[1024])::halfvec(1024),embedding_model='${model}',embedding_updated_at=now() WHERE catalog_item_id='g2'`,
            ),
          ],
          ["g-deleted", changed("DELETE FROM discovery_search_items WHERE catalog_item_id='g2'")],
          ["g-rebuilt", meanwhile(rebuild)],
        ] as const) {
          await items(...titled("g1", "g2", "g3"));
          voyage.says(answer);
          await again(tag);
          voyage.says(embeds());
          await again(tag + "-next");
        }
        await onBoth("DROP TABLE discovery_search_items_previous");
        // A market refresh has the item's lock and its row when the vector comes, and both are kept.
        await items(...titled("g1", "g2", "g3"));
        const refreshes: Promise<unknown>[] = [];
        voyage.says(
          meanwhile(async (db) => {
            const market = await db.connect();
            await market.query("BEGIN");
            await market.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('discovery-search-market-signals:' || $1::text, 0))",
              ["g2"],
            );
            await market.query(
              "UPDATE discovery_search_items SET lowest_price_amount=12.34,lowest_price_currency_code='usd',visible_quantity=3 WHERE catalog_item_id='g2'",
            );
            refreshes.push(
              delay(700)
                .then(() => market.query("COMMIT"))
                .finally(() => market.release()),
            );
          }),
        );
        await again("g-priced");
        await Promise.all(refreshes);
        expect(refreshes).toHaveLength(2);
        expect(
          await all(
            native,
            "SELECT catalog_item_id AS id,lowest_price_amount::text AS price FROM discovery_search_items WHERE search_embedding IS NOT NULL AND visible_quantity=3",
          ),
        ).toEqual([{ id: "g2", price: "12.34" }]);
        console.info("g: changed items");

        // A row held for longer than a statement may wait, or refused by the database. The
        // incumbent waits for the first without end, and stops at the second.
        await items(...titled("h1", "h2", "h3"));
        const holder = await native.connect();
        try {
          voyage.says(
            meanwhile(async () => {
              await holder.query("BEGIN");
              await holder.query("UPDATE discovery_search_items SET visible_quantity=1 WHERE catalog_item_id='h2'");
            }),
          );
          await alone("h-held", often);
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
        voyage.says(embeds());
        await alone("h-released", often);
        await level("h-level");
        await items(...titled("h1", "h2", "h3"));
        await onBoth(`CREATE FUNCTION refuse_h2() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
          CREATE TRIGGER refuse_h2 BEFORE UPDATE OF search_embedding ON discovery_search_items FOR EACH ROW
          WHEN (OLD.catalog_item_id='h2' AND NEW.search_embedding IS NOT NULL) EXECUTE FUNCTION refuse_h2()`);
        await alone("h-refused", often);
        await comeDue();
        note("h-refused-incumbent", await ts(), voyage.asked().length, await state(inc));
        await onBoth("DROP FUNCTION refuse_h2() CASCADE");
        await alone("h-accepted", often);
        await level("h-accepted-level");
        console.info("h: rows that cannot be stored");

        // Another worker takes the lease while the request is out. What Voyage answered is
        // stored, and nothing more is asked. A pass that died asks for the same items again.
        const taken =
          (answer: Answer): Answer =>
          async (response, texts) => {
            await control.query("UPDATE platform_control_leases SET owner_id='another-worker'");
            // Longer than it takes to find out.
            await delay(2_500);
            return answer(response, texts);
          };
        await items(...titled("i1", "i2"));
        voyage.says(taken(embeds()));
        await alone("i-taken");
        await control.query("DELETE FROM platform_control_leases");
        await alone("i-taken-next");
        await level("i-level");
        await items(...titled("i1", "i2"));
        voyage.says(taken(refuses(503)), embeds());
        await alone("i-taken-refused");
        await control.query("DELETE FROM platform_control_leases");
        voyage.says(() => probe.crash());
        await alone("i-crashed");
        voyage.says(embeds());
        await alone("i-still-leased");
        await control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");
        await alone("i-after-crash");
        await level("i-after-crash-level");
        console.info("i: lost leases");

        // Two at once, and one of each on the same tables: one asks, once.
        const slowly: Answer = async (response, texts) => {
          await delay(2_500);
          return embeds()(response, texts);
        };
        voyage.says(slowly);
        for (const [tag, other] of [
          ["j-native", () => probe.run()],
          ["j-incumbent", () => ts({}, native, control)],
        ] as const) {
          await items(...titled("j1", "j2"));
          await comeDue();
          const outcomes = await Promise.all([probe.run(), other()]);
          expect(outcomes.filter((outcome) => /^(?:contended|not due|embedded 0)$/u.test(outcome))).toHaveLength(1);
          expect(outcomes.filter((outcome) => /^(?:ran 2 2 2 |processed 2 embedded 2 )/u.test(outcome))).toHaveLength(
            1,
          );
          note(tag, voyage.asked().length, await state(native));
        }
        await level("j-level");

        // Both workers know the job during a handover, and one runs each interval.
        const single = { batchSize: 1 };
        await items(...titled("j3", "j4"));
        voyage.says(embeds());
        await comeDue();
        note("j-hands-over", await probe.run(single), await state(native));
        note("j-incumbent-waits", await ts(single, native, control));
        await comeDue();
        note("j-hands-back", await ts(single, native, control), await state(native));
        note("j-native-waits", await probe.run(single));
        await level("j-handover-level");
        console.info("j: concurrent runs, handover and handback");

        // Items that cannot be read are nothing to ask.
        await items(...titled("k1"));
        await onBoth("ALTER TABLE discovery_search_catalog_items RENAME TO gone");
        await again("k-unreadable");
        await onBoth("ALTER TABLE gone RENAME TO discovery_search_catalog_items");
        await again("k-readable");
        // A whole batch at the default settings.
        const description = "Lost Origin and other sets. ".repeat(60);
        await items(
          ...Array.from({ length: 130 }, (_, i) => ({ id: `k${1_000 + i}`, title: `Card ${i}`, description })),
        );
        const defaults = { timeoutMs: 15_000, retryBackoffBaseMs: 500, retryBackoffMaxMs: 10_000 };
        const began = performance.now();
        await again("k-many", defaults);
        console.info(`k: a whole batch, by both, in ${Math.round(performance.now() - began)} ms`);
        await again("k-rest", defaults);
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await voyage.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as due, got an answer for and stored, with the tokens or what it could not do;
// what the incumbent counted; how often each asked Voyage; and the items afterwards: + embedded by this
// model, = by another, ~ only the hash of its text, - neither. Where only the native job is asked, when it
// is due again.
const RECEIPTS = `
a-contended=contended
a-empty=ran 0 0 0 | embedded 0 | 0 |
a-again=not due | embedded 0 | 0 |
a-shorter=not due
b-texts=ran 7 7 7 totalTokensAmount=4304.00 | processed 7 embedded 7 tokens 4304 | 1 | b1+ b2+ b3+ b4+ b5+ b6+ b7+
b-none=ran 0 0 0 | embedded 0 | 0 | b1+ b2+ b3+ b4+ b5+ b6+ b7+
b-other-model=ran 2 0 0 voyage-4-lite:voyage-refused-401 | failed authentication 401 | 1 | b1+ b2= b3+ b4+ b5+ b6~ b7+
b-other-model-kept=ran 2 0 0 voyage-4-lite:voyage-refused-401 | failed authentication 401 | 1 | b1+ b2= b3+ b4+ b5+ b6~ b7+
b-other-model-replaced=ran 2 2 2 totalTokensAmount=46.00 | processed 2 embedded 2 tokens 46 | 1 | b1+ b2+ b3+ b4+ b5+ b6+ b7+
b-changed=ran 1 1 1 totalTokensAmount=185.00 | processed 1 embedded 1 tokens 185 | 1 | b1+ b2+ b3+ b4+ b5+ b6+ b7+
c-first=ran 2 2 2 totalTokensAmount=30.00 | processed 2 embedded 2 tokens 30 | 1 | c0- c1+ c2+ c3- c4- c5- c9-
c-second=ran 2 2 2 totalTokensAmount=30.00 | processed 2 embedded 2 tokens 30 | 1 | c0- c1+ c2+ c3+ c4+ c5- c9-
c-third=ran 1 1 1 totalTokensAmount=15.00 | processed 1 embedded 1 tokens 15 | 1 | c0- c1+ c2+ c3+ c4+ c5+ c9-
c-none=ran 0 0 0 | embedded 0 | 0 | c0- c1+ c2+ c3+ c4+ c5+ c9-
d-reversed=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | d1+ d2+ d3+
d-unnumbered=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | d1+ d2+ d3+
d-part-number=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | d1+ d2+ d3+
d-same-number=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | d1+ d2+ d3+
d-whole=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | d1+ d2+ d3+
d-no-tokens=ran 3 3 3 totalTokensAmount=0.00 | processed 3 embedded 3 tokens 0 | 1 | d1+ d2+ d3+
d-part-token=ran 3 3 3 totalTokensAmount=7.00 | processed 3 embedded 3 tokens 7 | 1 | d1+ d2+ d3+
d-minus-tokens=ran 3 3 3 totalTokensAmount=0.00 | processed 3 embedded 3 tokens 0 | 1 | d1+ d2+ d3+
d-worded-tokens=ran 3 3 3 totalTokensAmount=0.00 | processed 3 embedded 3 tokens 0 | 1 | d1+ d2+ d3+
e-unauthorized=ran 2 0 0 voyage-4-lite:voyage-refused-401 | failed authentication 401 | 1 | e1~ e2~
e-forbidden=ran 2 0 0 voyage-4-lite:voyage-refused-403 | failed authentication 403 | 1 | e1~ e2~
e-invalid=ran 2 0 0 voyage-4-lite:voyage-refused-400 | failed upstream 400 | 1 | e1~ e2~
e-null=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-no-data=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-null-entry=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-too-few=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-too-short=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-worded=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-no-direction=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-too-long=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed invalid-response | 1 | e1~ e2~
e-limited=ran 2 0 0 voyage-4-lite:voyage-refused-429 | failed rate-limit 429 | 4 | e1~ e2~
e-late=ran 2 0 0 voyage-4-lite:voyage-refused-408 | failed upstream 408 | 4 | e1~ e2~
e-down=ran 2 0 0 voyage-4-lite:voyage-refused-503 | failed upstream 503 | 4 | e1~ e2~
e-not-json=ran 2 0 0 voyage-4-lite:voyage-unreadable | failed upstream | 4 | e1~ e2~
e-hung-up=ran 2 0 0 voyage-4-lite:voyage-unreachable | failed upstream | 4 | e1~ e2~
e-silent=ran 2 0 0 voyage-4-lite:voyage-unreachable | failed timeout | 2 | e1~ e2~
e-answered-last=ran 2 2 2 totalTokensAmount=30.00 | processed 2 embedded 2 tokens 30 | 4 | e1+ e2+
e-told-to-wait=ran 1 1 1 totalTokensAmount=15.00 | processed 1 embedded 1 tokens 15 | 2 | e3+
f-refused=ran 1 0 0 voyage-4-lite:voyage-refused-401 | 1 | f1~ | again in 30 s
f-wait=ran 1 0 0 voyage-4-lite:voyage-refused-429 | 1 | f1~ | again in 120 s
f-wait-until=ran 1 0 0 voyage-4-lite:voyage-refused-503 | 1 | f1~ | again in 90 s
f-wait-too-long=ran 1 0 0 voyage-4-lite:voyage-refused-429 | 1 | f1~ | again in 3600 s
f-no-time-left=ran 1 0 0 voyage-4-lite:voyage-refused-500 | 1 | f1~ | again in 45 s
f-moved=ran 1 0 0 voyage-4-lite:voyage-refused-307 | 1 | f1~ | again in 30 s
f-flood=ran 1 0 0 voyage-4-lite:voyage-unreadable | 1 | f1~ | again in 30 s
f-answered=ran 1 1 1 totalTokensAmount=15.00 | 1 | f1+ | again
f-level=ran 0 0 0 | embedded 0 | 0 | f1+
g-changed=ran 3 3 2 totalTokensAmount=45.00 | processed 3 embedded 2 tokens 45 | 1 | g1+ g2~ g3+
g-changed-next=ran 1 1 1 totalTokensAmount=10.00 | processed 1 embedded 1 tokens 10 | 1 | g1+ g2+ g3+
g-embedded=ran 3 3 2 totalTokensAmount=45.00 | processed 3 embedded 2 tokens 45 | 1 | g1+ g2+ g3+
g-embedded-next=ran 0 0 0 | embedded 0 | 0 | g1+ g2+ g3+
g-deleted=ran 3 3 2 totalTokensAmount=45.00 | processed 3 embedded 2 tokens 45 | 1 | g1+ g3+
g-deleted-next=ran 0 0 0 | embedded 0 | 0 | g1+ g3+
g-rebuilt=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | g1+ g2+ g3+
g-rebuilt-next=ran 0 0 0 | embedded 0 | 0 | g1+ g2+ g3+
g-priced=ran 3 3 3 totalTokensAmount=45.00 | processed 3 embedded 3 tokens 45 | 1 | g1+ g2+ g3+
h-held=ran 3 2 2 h2:record-unavailable totalTokensAmount=45.00 | 1 | h1+ h2~ h3+ | again in 30 s
h-released=ran 1 1 1 totalTokensAmount=15.00 | 1 | h1+ h2+ h3+ | again
h-level=ran 0 0 0 | embedded 0 | 0 | h1+ h2+ h3+
h-refused=ran 3 2 2 h2:record-refused totalTokensAmount=45.00 | 1 | h1+ h2~ h3+ | again in 30 s
h-refused-incumbent=failed | 1 | h1+ h2~ h3~
h-accepted=ran 1 1 1 totalTokensAmount=15.00 | 1 | h1+ h2+ h3+ | again
h-accepted-level=ran 0 0 0 | embedded 0 | 0 | h1+ h2+ h3+
i-taken=lease lost | 1 | i1+ i2+ | again in 3600 s
i-taken-next=ran 0 0 0 | 0 | i1+ i2+ | again in 3600 s
i-level=ran 0 0 0 | embedded 0 | 0 | i1+ i2+
i-taken-refused=lease lost | 1 | i1~ i2~ | again in 3600 s
i-crashed=gone | 1 | i1~ i2~ | again in 3600 s
i-still-leased=contended | 0 | i1~ i2~ | again
i-after-crash=ran 2 2 2 totalTokensAmount=30.00 | 1 | i1+ i2+ | again in 3600 s
i-after-crash-level=ran 0 0 0 | embedded 0 | 0 | i1+ i2+
j-native=1 | j1+ j2+
j-incumbent=1 | j1+ j2+
j-level=ran 0 0 0 | embedded 0 | 0 | j1+ j2+
j-hands-over=ran 1 1 1 totalTokensAmount=15.00 | j3+ j4-
j-incumbent-waits=embedded 0
j-hands-back=processed 1 embedded 1 tokens 15 | j3+ j4+
j-native-waits=not due
j-handover-level=ran 0 0 0 | embedded 0 | 0 | j3+ j4+
k-unreadable=database refused | failed | 0 | k1-
k-readable=ran 1 1 1 totalTokensAmount=15.00 | processed 1 embedded 1 tokens 15 | 1 | k1+
k-many=ran 128 128 128 totalTokensAmount=218514.00 | processed 128 embedded 128 tokens 218514 | 1 | 128+ 0= 0~ 2-
k-rest=ran 2 2 2 totalTokensAmount=3416.00 | processed 2 embedded 2 tokens 3416 | 1 | 130+ 0= 0~ 0-
`
  .trim()
  .split("\n");
