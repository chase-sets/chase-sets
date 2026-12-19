import type { ResolvedActor } from "@chase-sets/auth-context";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { catalogApiPermissionMiddleware } from "../../../support/request-support/permission-middleware";
import {
  countFingerprint,
  countQueryKey,
  countSpendSchema,
  type CountQuote,
  type ScrydexCountQuery,
} from "../domain/count-acquisition";
import { catalogCountHistorySchemaSql } from "../read-model/count-schema";
import { emptyScrydexUsageAuthority } from "../domain/scrydex-usage-authority";
import { countAccountSlot, createCountStore } from "../read-model/count-store";
import { catalogScopeSyncBatchSchemaSql } from "../read-model/schema";
import vectors from "../tests/count-fingerprint-vectors.json";
import { createScopeSyncCountRuntime } from "./count-runtime";
import {
  assertQuoteParityDatabase,
  queryQuoteParityRows,
  quoteParityConfig,
  quoteReadPlan,
  replayRetainedQuote,
  spendReadPlan,
  type QuoteParityRequest,
  type SpendParityRequest,
} from "./retained-count-quote-db-parity.test-support";
import { scopeSyncBatchRoutes } from "./route";
import type { ScopeSyncBatchServices } from "./runtime";

const config = quoteParityConfig(
  process.env.CATALOG_RETAINED_QUOTE_PARITY_PG_URL,
  process.env.CATALOG_RETAINED_QUOTE_PARITY_PG_TOKEN,
  process.env.CATALOG_RETAINED_QUOTE_PARITY_BINARY,
);
const mount = "/api/catalog/scope-sync-batches";
const quoteId = "00000000-0000-4000-8000-000000000001";
const historicalDebit = "00000000-0000-4000-8000-000000000002";
const latestDebit = "00000000-0000-4000-8000-000000000003";
const staleDebit = "00000000-0000-4000-8000-000000000004";
const latestQuote = "00000000-0000-4000-8000-000000000005";
const staleQuote = "00000000-0000-4000-8000-000000000006";
const now = "2026-02-06T12:00:00.000Z";
const nowMs = Date.parse(now);
const observedAt = "2026-02-06T11:45:00.000Z";
const expiresAt = "2026-02-06T12:15:00.000Z";
const slot = countAccountSlot("staging", "synthetic");
const actor: ResolvedActor = {
  roleKey: "platform-admin",
  permissions: ["catalog.view"],
  sessionId: "synthetic-session",
  membershipId: "synthetic-membership",
  tenantId: "tnt_test",
  accountId: "acc_test",
  userId: "usr_test",
};
const query: ScrydexCountQuery = {
  environment: "staging",
  accountRevision: "synthetic",
  providerKey: "scrydex",
  productDomain: "one-piece",
  profileKey: "synthetic",
  profileVersion: "1",
  unitKey: "synthetic-cards",
  kind: "cards",
  languageCode: "en",
  parentValue: "synthetic-expansion",
  requestFingerprint: "a".repeat(64),
};
const key = countQueryKey(query);

function mounted(
  db: PgQueryable,
  request: QuoteParityRequest,
  spend?: Readonly<{ selected: ScopeSyncBatchServices["countSpend"]; actor?: ResolvedActor | null }>,
) {
  const forbidden = async () => {
    throw new Error("Retained quote parity must not send, read provider profiles, or open a write transaction.");
  };
  const currentActor =
    spend?.actor !== undefined
      ? spend.actor
      : { ...actor, tenantId: request.tenant, accountId: request.account, userId: request.user };
  const pool: PgTransactionalPool = { query: db.query.bind(db), connect: forbidden };
  const runtime = createScopeSyncCountRuntime({
    pool,
    store: createCountStore(pool, countAccountSlot(request.environment, "synthetic"), () => now),
    environment: request.environment,
    accountRevision: "synthetic",
    profiles: { getActiveProfileVersion: forbidden, listProfileVersions: forbidden },
    adapterOptions: { fetch: forbidden },
    now: () => now,
  });
  const app = new Hono<{ Variables: { context: EventStoreContext; actor: ResolvedActor | null } }>();
  app.use("*", async (c, next) => {
    c.set("actor", currentActor);
    if (currentActor) c.set("context", createActorEventStoreContext(currentActor));
    await next();
  });
  app.use("/api/catalog/*", catalogApiPermissionMiddleware);
  app.route(
    mount,
    scopeSyncBatchRoutes({
      getCountQuote: runtime.getCountQuote,
      countSpend: spend?.selected ?? runtime.countSpend,
    } as ScopeSyncBatchServices),
  );
  return app;
}

async function append(
  db: PgQueryable,
  row: {
    eventId: string;
    kind: string;
    quote?: string;
    queryKey?: string;
    debitId?: string;
    scope?: string;
    countKind?: "cards";
    accountSlot?: string;
    payload: unknown;
    recordedAt?: string;
  },
) {
  await db.query(
    `INSERT INTO catalog_scope_sync_count_history
      (event_id, account_slot, event_kind, quote_id, query_key, debit_id, scope_record_id, count_kind, payload, recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::timestamptz)`,
    [
      row.eventId,
      row.accountSlot ?? slot,
      row.kind,
      row.quote ?? null,
      row.queryKey ?? null,
      row.debitId ?? null,
      row.scope ?? null,
      row.countKind ?? null,
      JSON.stringify(row.payload),
      row.recordedAt ?? now,
    ],
  );
}

async function seedSpend(db: PgQueryable) {
  for (const [eventId, recordedAt, accountSlot] of [
    ["spend-uncertain", "2026-02-06T11:30:00.000Z", slot],
    ["spend-overflow", "2026-02-06T11:40:00.000Z", slot],
    ["spend-future", "2026-02-06T12:00:00.001Z", slot],
    ["spend-malformed", "2026-02-06T11:55:00.000Z", slot],
    ["spend-foreign-slot", "2026-02-06T11:15:00.000Z", countAccountSlot("staging", "foreign")],
  ] as const) {
    await append(db, {
      eventId,
      recordedAt,
      accountSlot,
      kind: "debit",
      quote: quoteId,
      countKind: "cards",
      payload: {},
    });
  }
  await db.query(
    `INSERT INTO catalog_scope_sync_count_history(event_id, account_slot, event_kind, debit_id, payload)
     VALUES ($1,$2,'result',$3,$4::jsonb)`,
    [
      "spend-overflow-result",
      slot,
      "spend-overflow",
      '{"outcome":"complete","evidence":{"unprojected":1e400,"observedAt":"2026-02-06T06:40:00-05:00"}}',
    ],
  );
  await append(db, {
    eventId: "spend-malformed-result",
    kind: "result",
    debitId: "spend-malformed",
    payload: { outcome: "complete", evidence: { expiresAt: false } },
  });
}

async function compareSpend(db: PgQueryable, request: QuoteParityRequest, binary: string) {
  await seedSpend(db);
  let selectedReads = 0;
  const selected: ScopeSyncBatchServices["countSpend"] = async (input) => {
    const spendRequest: SpendParityRequest = { ...input, view: "spend", now, environment: request.environment };
    const reply = await replayRetainedQuote(binary, spendRequest, spendReadPlan(slot, input), (read) =>
      queryQuoteParityRows(db, read),
    );
    expect(reply.status).toBe(200);
    selectedReads++;
    return z.array(countSpendSchema).parse(reply.body);
  };
  const chosen = mounted(db, request, { selected });
  const incumbent = mounted(db, request);
  const path = `${mount}/counts/spend`;
  for (const [suffix, expected] of [
    ["", ["spend-overflow", "spend-uncertain", staleDebit, latestDebit, historicalDebit]],
    ["?limit=1&" + new URLSearchParams({ before: "2026-02-06T06:20:00.000-05:00" }), [historicalDebit]],
    ["?limit=2", []],
  ] as const) {
    const [left, right] = await Promise.all([incumbent.request(path + suffix), chosen.request(path + suffix)]);
    expect([left.status, right.status]).toEqual([200, 200]);
    expect([left.headers.get("cache-control"), right.headers.get("cache-control")]).toEqual(["no-store", "no-store"]);
    const incumbentBody = z.array(countSpendSchema).parse(await left.json());
    expect(incumbentBody.map((entry) => entry.debitId)).toEqual(expected);
    if (suffix === "") {
      expect(incumbentBody.slice(0, 2)).toMatchObject([
        { outcome: "complete", observedAt: "2026-02-06T06:40:00-05:00" },
        { outcome: "uncertain", observedAt: null },
      ]);
    }
    expect(await right.json()).toEqual(incumbentBody);
  }
  expect(selectedReads).toBe(3);
  for (const [denied, status] of [
    [null, 401],
    [{ ...actor, roleKey: "seller" }, 403],
  ] as const) {
    const forbiddenDatabase: PgQueryable = {
      query: async () => {
        throw new Error("Denied spend must not read the fixture.");
      },
    };
    const response = await mounted(forbiddenDatabase, request, { selected, actor: denied }).request(path);
    expect(response.status).toBe(status);
  }
  expect(selectedReads).toBe(3);
}

async function seedDebit(
  db: PgQueryable,
  eventId: string,
  quote: string,
  observedAt: string,
  expiresAt: string,
  totalCount: number,
) {
  await append(db, {
    eventId,
    kind: "debit",
    quote,
    queryKey: key,
    recordedAt: observedAt,
    countKind: "cards",
    scope: "synthetic-record",
    payload: { query, credits: 1 },
  });
  await append(db, {
    eventId: `result-${eventId}`,
    kind: "result",
    quote,
    queryKey: key,
    debitId: eventId,
    payload: {
      outcome: "complete",
      evidence: {
        query,
        sourceId: eventId,
        totalCount,
        observedAt,
        expiresAt,
        validationKind: "page-1-count",
        returnedPage: 1,
        returnedItemCount: 10,
        pageSize: 10,
      },
    },
  });
}

async function seed(db: PgQueryable) {
  const stored = {
    quoteId,
    membershipFingerprint: "synthetic-membership",
    selection: JSON.parse(vectors[0]!.input) as unknown,
    authority: { fingerprint: "synthetic-authority", headroom: 30, allowed: true },
    targets: [{ scopeRecordId: "synthetic-record", query, source: null, blocked: false }],
    plannedCredits: 1,
    cap: 1,
    expiresAt: "2026-02-06T11:59:00.000Z",
    state: "quoted",
  } satisfies Omit<CountQuote, "fingerprint">;
  const fingerprint = countFingerprint(stored);
  const owner = countFingerprint({ tenantId: actor.tenantId, account: actor.accountId, user: actor.userId });
  await append(db, {
    eventId: "synthetic-quote",
    kind: "quoted",
    quote: quoteId,
    payload: { owner, quote: { ...stored, fingerprint } },
  });
  await append(db, { eventId: "synthetic-approved", kind: "approved", quote: quoteId, payload: {} });
  await append(db, {
    eventId: "synthetic-allocation",
    kind: "allocated",
    quote: quoteId,
    recordedAt: "2026-02-06T11:50:00.000Z",
    payload: {
      schemaVersion: "catalog-count-quote-allocation/v1",
      admission: "whole-quote",
      plannedCredits: 6,
      quoteFingerprint: fingerprint,
      authorityFingerprint: "synthetic-authority",
      expiresAt,
    },
  });
  await seedDebit(db, historicalDebit, quoteId, "2026-02-06T11:00:00.000Z", "2026-02-06T11:15:00.000Z", 12);
  await seedDebit(db, latestDebit, latestQuote, "2026-02-06T11:59:00.000Z", expiresAt, 42);
  await append(db, {
    eventId: "synthetic-usage",
    kind: "usage",
    payload: {
      remainingCredits: 30,
      totalCredits: 100,
      observedAt,
      attemptState: "checked",
      billingPeriod: {
        startsAt: "2026-02-01T00:00:00.000Z",
        endsAt: "2026-03-01T00:00:00.000Z",
        overageCreditsConsumed: 0,
      },
    },
  });
  // An empty summary at position 0: both readers fold the retained history after it.
  await db.query(
    `INSERT INTO catalog_scope_sync_count_usage_authority (account_slot,payload,folded_through,updated_at)
     VALUES ($1,$2::jsonb,0,$3::timestamptz)`,
    [slot, JSON.stringify(emptyScrydexUsageAuthority), now],
  );
  await db.query(
    `INSERT INTO catalog_scope_sync_batches
      (batch_id,selection,budget,plan_fingerprint,preview,status,event_context,updated_at)
     VALUES ($1,'{}'::jsonb,$2::jsonb,$3,'{}'::jsonb,'queued','{}'::jsonb,$4::timestamptz)`,
    [
      "synthetic-batch",
      JSON.stringify({ creditedProviderRequestLimits: { scrydex: 4 } }),
      "synthetic-plan",
      "2026-02-06T10:00:00.000Z",
    ],
  );
}

describe.skipIf(config === undefined)("Catalog retained quote same-database parity", () => {
  it("compares mounted Hono and Rust for ordinary, staging preparation and spend reads", async () => {
    if (!config) throw new Error("Missing Catalog quote parity opt-in.");
    const pools = createMultiContextTestPools({ test: config.url });
    try {
      const db = await pools.test.connect();
      try {
        await assertQuoteParityDatabase(db, config.token);
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try {
          const lease = await db.query("SELECT pg_try_advisory_xact_lock(94, 441817) AS held");
          expect(lease.rows).toEqual([{ held: true }]);
          await assertQuoteParityDatabase(db, config.token);
          await db.query("CREATE SCHEMA catalog_retained_quote_parity");
          await db.query("SET LOCAL search_path = catalog_retained_quote_parity, pg_catalog");
          await db.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
          await db.query("SET LOCAL statement_timeout = '3s'");
          await db.query(catalogScopeSyncBatchSchemaSql);
          await db.query(catalogCountHistorySchemaSql);
          await seed(db);

          const request = {
            view: "ordinary",
            quoteId,
            environment: "staging",
            tenant: actor.tenantId,
            account: actor.accountId,
            user: actor.userId,
            now,
            nowMs,
          } as const satisfies QuoteParityRequest;
          let comparisons = 0;
          async function compare(
            request: QuoteParityRequest,
            mode: Parameters<typeof quoteReadPlan>[1],
            status: number,
            checkedMs: number | null = Date.parse(observedAt),
          ) {
            const app = mounted(db, request);
            const suffix = request.view === "preparation" ? "?view=preparation" : "";
            const response = await app.request(`${mount}/counts/quote/${request.quoteId}${suffix}`);
            expect(response.status).toBe(status);
            const incumbent: unknown = await response.json();
            const plan = quoteReadPlan(
              {
                slot: countAccountSlot(request.environment, "synthetic"),
                quoteId: request.quoteId,
                key,
                nowMs,
                checkedMs,
                foldedThrough: "0",
              },
              mode,
            );
            const rust = await replayRetainedQuote(config!.binary, request, plan, (read) =>
              queryQuoteParityRows(db, read),
            );
            expect(rust.status).toBe(status);
            if (status === 200) expect(rust.body).toEqual(incumbent);
            else {
              expect(rust.body).toBeNull();
              expect(incumbent).toMatchObject({ error: { code: "count-acquisition-refused" } });
            }
            comparisons++;
            return incumbent;
          }

          expect(await compare(request, "ordinary", 200)).toMatchObject({
            state: "complete",
            targets: [{ source: { sourceId: latestDebit, totalCount: 42 } }],
          });
          const preparation = { ...request, view: "preparation" } as const;
          const open = await compare(preparation, "preparation", 200);
          expect(open).toMatchObject({
            currentAuthority: { state: "allowed", headroom: 20 },
            admission: { state: "active", plannedCredits: 6 },
            debits: { status: "complete", reason: null, rows: [{ debitId: historicalDebit, outcome: "complete" }] },
          });
          await compare({ ...request, account: "acc_other" }, "quote-only", 409);
          await compare({ ...request, quoteId: "00000000-0000-4000-8000-000000000009" }, "quote-only", 409);
          await compare({ ...preparation, environment: "production" }, "none", 409);

          await seedDebit(db, staleDebit, staleQuote, "2026-02-06T11:20:00.000Z", "2026-02-06T11:35:00.000Z", 72);
          expect(await compare(request, "ordinary", 200)).toMatchObject({
            targets: [{ source: { sourceId: historicalDebit, totalCount: 12 } }],
          });
          // PostgreSQL JSONB can retain 1e400; pg's JS parser sees Infinity, not a nullable balance.
          // Both readers fold it as a failed read dated when it was recorded, which closes the
          // authority while keeping the earlier check's time.
          await db.query(
            `INSERT INTO catalog_scope_sync_count_history(event_id, account_slot, event_kind, payload)
               VALUES ($1,$2,'usage',$3::jsonb)`,
            [
              "synthetic-overflow-usage",
              slot,
              '{"remainingCredits":1e400,"totalCredits":100,"observedAt":"2026-02-06T11:45:00.000Z","attemptState":"checked"}',
            ],
          );
          const closed = await compare(preparation, "preparation", 200);
          expect(closed).toMatchObject({
            currentAuthority: {
              state: "unknown",
              headroom: null,
              usageObservedAt: observedAt,
            },
            debits: { status: "complete", rows: [{ debitId: historicalDebit }] },
          });
          const fingerprint = (body: unknown) =>
            (body as { currentAuthority: { usageFingerprint: string } }).currentAuthority.usageFingerprint;
          expect(fingerprint(closed)).toMatch(/^[a-f0-9]{64}$/u);
          expect(fingerprint(closed)).not.toBe(fingerprint(open));
          expect(comparisons).toBe(7);
          await compareSpend(db, request, config.binary);
        } finally {
          await db.query("ROLLBACK");
        }
        await assertQuoteParityDatabase(db, config.token);
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }, 30_000);
});
