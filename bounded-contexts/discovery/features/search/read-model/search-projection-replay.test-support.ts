import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { createProjectionAwarePool, createSubscriptionRunner } from "@chase-sets/bounded-context-runtime";
import type { ProjectorHandler, ProjectorHandlerContext } from "@chase-sets/event-core/projector";
import {
  getProjectionCascadeController,
  type PgTransactionalPool,
  type PgPoolClient,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { module as discovery } from "../../../index";
import { aliasSearchContributionEnabled } from "../domain/alias-rollout";
import { liveMarketSignalSql } from "./market-signals";
import { buildDiscoverySearchItemProjectionHandlers } from "./projection";
import { nativeHostReferenceSubscription } from "../tests/native-host-reference-test-support";

export const name = "search_projection_parity";
export const key = "discovery-search-item-projection:catalog:v9";

export function configure(url?: string, marker?: string, binary?: string) {
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const parsed =
    url &&
    /^postgresql:\/\/search_projection_parity:[a-f0-9]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/search_projection_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !parsed ||
    parsed.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("Expected complete literal loopback search projection fixture settings.");
  return { url: parsed, marker: "search-projection-parity:" + marker, binary };
}

export function schemaPool(
  raw: PgTransactionalPool,
  schema: "search_events" | "search_incumbent" | "search_native" | "search_control" | "incumbent_control" | "public",
): PgTransactionalPool {
  const connect = async () => {
    const client: PgPoolClient = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path',$1,false)", [
        schema === "public" ? "public, pg_catalog, search_extensions" : schema + ", pg_catalog, public",
      ]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client: PgPoolClient = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

export function runner(target: PgTransactionalPool, source: PgTransactionalPool, apply?: ProjectorHandler) {
  const db = createProjectionAwarePool(target);
  const services = discovery.createServices(db, {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === "discovery-search-item-projection" && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  // Only the native host applies this group; the runner applies the incumbent reference handlers.
  const subscription = nativeHostReferenceSubscription(matches[0]!, db);
  expect(subscription.projectionCascadeChunkSize).toBe(500);
  const result = createSubscriptionRunner(
    "discovery",
    target,
    source,
    apply
      ? { ...subscription, handlers: Object.fromEntries(Object.keys(subscription.handlers).map((t) => [t, apply])) }
      : subscription,
  );
  expect(result).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  return result;
}

export type Statement = { sql: string; values: readonly unknown[] };
const compact = (sql: string) => sql.trim().replace(/\s+/gu, " ");

// The real incumbent runs first. It supplies only per-statement dictionaries,
// never its query results. Each Rust read is answered by the native transaction.
export function replay(binary: string) {
  const traces = new Map<string, Statement[]>();
  const incumbent: ProjectorHandler = async (event, ctx?: ProjectorHandlerContext) => {
    const db = ctx?.db;
    if (!db) throw new Error("Missing incumbent transaction");
    const trace: Statement[] = [];
    traces.set(event.id, trace);
    const handlers = buildDiscoverySearchItemProjectionHandlers({
      async query<Row>(sql: string, values: readonly unknown[] = []) {
        // The market refresh takes the item's lock again. The transaction holds it by then, so
        // the backend asks for it once.
        const held = sql === liveMarketSignalSql.lock && trace.some((s) => s.sql === sql && s.values[0] === values[0]);
        if (!held) trace.push({ sql, values });
        const reply = await db.query<Row>(sql, values);
        return { ...reply, rows: [...reply.rows] };
      },
    });
    await handlers[event.type]!(event, ctx);
  };
  const native: ProjectorHandler = async (event, ctx?: ProjectorHandlerContext) => {
    const db = ctx?.db,
      trace = traces.get(event.id),
      cascade = getProjectionCascadeController();
    if (!db || !trace || !cascade) throw new Error("Missing transaction, reference trace or cascade controller");
    await replayTrace(trace, db, { event, ctx, cascade });
  };

  async function replayTrace(
    trace: Statement[],
    db: NonNullable<ProjectorHandlerContext["db"]>,
    handler?: {
      event: Parameters<ProjectorHandler>[0];
      ctx: ProjectorHandlerContext;
      cascade: NonNullable<ReturnType<typeof getProjectionCascadeController>>;
    },
  ) {
    const label = handler?.event.type ?? "reset";
    const cascade = handler?.cascade;
    const child = spawn(binary, [], { env: {}, timeout: 90000, stdio: ["pipe", "pipe", "pipe"] });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      stderr = (stderr + s).slice(-128);
    });
    const send = (v: unknown) => child.stdin.write(JSON.stringify(v) + "\n");
    let index = 0,
      done = false,
      saved = false;
    let ordinal: number | undefined,
      previous: string | null = null;
    try {
      send({
        ...(handler ? { event: handler.event } : { reset: true }),
        aliases: aliasSearchContributionEnabled(),
        slots: trace.map((s) => s.values),
      });
      for await (const line of createInterface({ input: child.stdout })) {
        handler?.ctx.throwIfLeaseLost?.();
        const msg: Record<string, unknown> = JSON.parse(line);
        if (done) throw new Error("Unexpected trailing frame");
        if (msg.load === true && ordinal === undefined && cascade) {
          ordinal = cascade.nextOrdinal();
          const cursor = await cascade.loadCursor(ordinal);
          previous = cursor.cursorId;
          send(cursor);
        } else if (msg.save === true && ordinal !== undefined && !saved && cascade) {
          const { slot, completed, refreshed } = msg;
          const cursor =
            slot === null
              ? previous
              : typeof slot === "number" && Number.isSafeInteger(slot) && slot < index
                ? trace[slot]?.values[0]
                : undefined;
          if (
            (cursor !== null && typeof cursor !== "string") ||
            typeof completed !== "boolean" ||
            typeof refreshed !== "number" ||
            !Number.isSafeInteger(refreshed) ||
            refreshed < 0 ||
            refreshed > cascade.budgetRemaining() ||
            (!completed && refreshed !== cascade.budgetRemaining())
          )
            throw new Error("Invalid progress frame");
          cascade.consume(refreshed);
          await cascade.saveCursor(ordinal, cursor, completed);
          if (!completed) cascade.markExhausted();
          saved = true;
        } else if (msg.clock === true) {
          // No source timestamp exists for a missing child. Freeze the fixture
          // clock at the incumbent's content refresh, not the event timestamp.
          send(trace[index]?.values[3]);
        } else if (msg.done === true) {
          if (index !== trace.length || msg.complete !== !cascade?.isExhausted()) throw new Error("Incomplete replay");
          done = true;
        } else {
          const expected = trace[index++];
          const { sql, slots } = msg;
          if (
            !expected ||
            typeof sql !== "string" ||
            compact(sql) !== compact(expected.sql) ||
            !Array.isArray(slots) ||
            slots.length !== expected.values.length ||
            !slots.every((n) => Number.isSafeInteger(n) && n >= 0 && n < expected.values.length)
          )
            throw new Error("Unexpected search SQL or bind frame " + label + " #" + index);
          const binds = slots.map((n: number) => expected.values[n]);
          if (!isDeepStrictEqual(binds, expected.values))
            throw new Error("Search bind order differs for " + label + " #" + index);
          const reply = await db.query(sql, binds);
          send({ rows: reply.rows, count: reply.rowCount ?? 0 });
        }
      }
      if ((await closed) !== 0 || !done) {
        const stage =
          /^Error: "(input|decode|bind|bind count|bind cursor|row|cursor|clock|number|content|document|output)"\s*$/u.exec(
            stderr,
          )?.[1] ?? "protocol";
        throw new Error("Search replay refused " + label + " at " + stage + " after " + index + " statements");
      }
    } finally {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      await closed;
    }
  }
  return { incumbent, native, reset: (trace: Statement[], db: PgQueryable) => replayTrace(trace, db) };
}

// Compare every column, including TS vectors, exact timestamps and nullable
// embedding/market metadata. Only runtime bookkeeping wall clocks differ.
export async function data(db: PgQueryable) {
  return (
    await db.query(`
    SELECT 'items' AS kind,to_jsonb(t)::text AS value FROM discovery_search_items t
    UNION ALL SELECT 'terms',to_jsonb(t)::text FROM discovery_search_item_identity_terms t
    UNION ALL SELECT 'contents',to_jsonb(t)::text FROM discovery_search_product_contents t
    UNION ALL SELECT 'sources',to_jsonb(t)::text FROM discovery_search_catalog_items t
    UNION ALL SELECT 'blueprints',to_jsonb(t)::text FROM discovery_search_catalog_blueprints t
    UNION ALL SELECT 'dimensions',to_jsonb(t)::text FROM discovery_search_catalog_dimensions t
    UNION ALL SELECT 'options',to_jsonb(t)::text FROM discovery_search_catalog_dimension_options t
    UNION ALL SELECT 'rules',to_jsonb(t)::text FROM discovery_search_catalog_blueprint_dimensions t
    UNION ALL SELECT 'categories',to_jsonb(t)::text FROM discovery_search_catalog_categories t
    UNION ALL SELECT 'fields',to_jsonb(t)::text FROM discovery_search_catalog_fields t
    UNION ALL SELECT 'references',to_jsonb(t)::text FROM discovery_search_catalog_reference_records t
    UNION ALL SELECT 'redirects',to_jsonb(t)::text FROM discovery_slug_redirects t
    ORDER BY kind,value`)
  ).rows;
}
export async function progress(db: PgQueryable) {
  return {
    checkpoint: (
      await db.query(
        "SELECT to_jsonb(c)-'updated_at' AS state FROM event_subscription_checkpoints c ORDER BY checkpoint_key",
      )
    ).rows,
    marker: (
      await db.query(
        "SELECT to_jsonb(m)-'updated_at' AS state FROM event_projection_recovery_markers m ORDER BY projection_key",
      )
    ).rows,
    ledger: (
      await db.query(
        "SELECT to_jsonb(a)-'updated_at'-'started_at' AS state FROM event_subscription_applications a ORDER BY global_position",
      )
    ).rows,
    cascade: (
      await db.query(
        "SELECT projection_key,event_id,cascade_ordinal,cursor_id,completed FROM event_projection_cascade_progress ORDER BY event_id,cascade_ordinal",
      )
    ).rows,
  };
}
