import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import { createCountStore, countAccountSlot } from "../read-model/count-store";
import { createCountAcquisition } from "./count-acquisition";
import { createScopeSyncCountRuntime } from "./count-runtime";
import { createCatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/providers/provider-integration-profile-store";
import { createPgCatalogProviderOptionQueryCacheStore } from "../../source-observations/api/providers/provider-option-query-cache";
import {
  scrydexCountQuery,
  createScrydexOnePieceProviderAdapter,
  SCRYDEX_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY as unitKey,
  SCRYDEX_ONE_PIECE_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY as sealedUnitKey,
  SCRYDEX_ONE_PIECE_SET_REFERENCE_DATA_UNIT_KEY,
} from "../../source-observations/api/providers/scrydex/adapter";
import { CountPeriodCapRefused, countFingerprint } from "../domain/count-acquisition";
import { createScopeSyncBatchRuntime } from "./runtime";
import { previewCatalogSyncProviderParticipation } from "../../source-observations/api/catalog-sync-scope-planner";
import { ProviderAdapterRegistry } from "../../source-observations/api/provider-adapters/registry";
import type { ProviderUsageSnapshot } from "../../source-observations/api/provider-adapters/provider-adapter";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { catalogCountHistorySchemaMigrations } from "../read-model/count-schema";

const base = process.env.TEST_DATABASE_URL;
if (!base && process.env.CI) throw new Error("TEST_DATABASE_URL is required for count acquisition DB proof.");
const describeDb = base ? describe : describe.skip;
describeDb("AC2/AC4 count acquisition durable caps and replica claims", () => {
  let pools: Readonly<Record<"catalog", PgTransactionalPool>>;
  let catalogUrl: string;
  let now: string;
  // A complete check carries its billing period; one spanning every test's clock moves.
  let usagePeriod: NonNullable<ProviderUsageSnapshot["billingPeriod"]>;
  const slot = countAccountSlot("test", "runtime");
  const context: EventStoreContext = {
    tenantId: "tnt_synthetic",
    audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
  };
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["catalog"], "scrydex_count_acquisition");
    catalogUrl = urls.catalog;
    await ensureMultiContextTestDatabases(base!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.catalog.query(catalogModule.schemaSql);
    now = new Date().toISOString();
    usagePeriod = {
      startsAt: new Date(Date.parse(now) - 86_400_000).toISOString(),
      endsAt: new Date(Date.parse(now) + 30 * 86_400_000).toISOString(),
      overageCreditsConsumed: 0,
    };
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });
  async function setup(remaining = 2, pool = pools.catalog) {
    const store = createCountStore(pool, slot, () => now);
    await store.retainUsage({
      remainingCredits: remaining,
      totalCredits: remaining,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: usagePeriod,
    } as ProviderUsageSnapshot);
    const query = scrydexCountQuery({
      environment: "test",
      accountRevision: "runtime",
      productDomain: "one-piece",
      profileKey: "one-piece-card-print-source-observation",
      profileVersion: "2026.06.22",
      unitKey,
      kind: "cards",
      languageCode: "en",
      parentValue: "OP01",
    });
    const send = vi.fn(async () => ({
      totalCount: 121,
      pageSize: 100,
      returnedPage: 1 as const,
      returnedItemCount: 100,
      observedAt: now,
    }));
    const engine = createCountAcquisition({
      ledger: {
        ...store,
        admit: (quote, owner, authority, period) => store.admit(pool, quote, owner, authority, period),
        admitPeriod: (quote, owner, period) => store.admitPeriod(pool, quote, owner, period),
        approve: (id, fingerprint, owner) => store.approve(pool, id, fingerprint, owner),
        claim: (quote, target, owner, authority, executionId, period) =>
          store.claim(pool, quote, target, owner, authority, executionId, period),
        end: (quoteId, executionId, owner, state) => store.end(pool, quoteId, executionId, owner, state),
      },
      resolve: async () => ({
        membershipFingerprint: "synthetic-membership",
        targets: [
          {
            scopeRecordId: "scope-synthetic",
            query,
            source: await store.read(query),
            blocked: await store.blocked(query),
          },
        ],
      }),
      send,
      allowed: () => true,
      now: () => now,
    });
    return { store, query, send, engine };
  }
  it("still counts in its billing period what an earlier count capture sent", async () => {
    const store = createCountStore(pools.catalog, slot, () => now);
    const startsAt = usagePeriod.startsAt;
    await store.retainUsage({
      remainingCredits: 100,
      totalCredits: 100,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: usagePeriod,
    } as ProviderUsageSnapshot);
    const moved = (from: string, by: number) => new Date(Date.parse(from) + by).toISOString();
    const send = (debitedAt: string, own: object = {}) => ({ category: "usage", debitedAt, status: 200, ...own });
    const unresolved = { status: undefined };
    const recent = send(moved(now, -60_000));
    const save = (runId: string, sends: readonly object[]) =>
      pools.catalog.query(
        "INSERT INTO catalog_scope_sync_count_capture_history (run_id,owner_hash,payload) VALUES ($1,'synthetic',$2::jsonb)",
        [runId, JSON.stringify({ sends })],
      );
    // Only what a run said last counts.
    await save("run-synthetic", [recent, recent, recent]);
    await save("run-synthetic", [
      recent,
      send(startsAt, unresolved),
      send(moved(startsAt, -1), unresolved),
      send(moved(startsAt, 1)),
      send(moved(now, -60_000), { category: "count" }),
    ]);
    expect((await store.periodLedger("run-next")).durableCredits).toBe(2);
    expect((await store.periodLedger("run-synthetic")).durableCredits).toBe(0);
    await save("run-other", [recent]);
    expect((await store.periodLedger("run-next")).durableCredits).toBe(3);
  });
  it("AC4 concurrent staging acquisitions crossing the period cap admit only the in-cap one; U counts each commitment once", async () => {
    const period = {
      startsAt: new Date(Date.parse(now) - 86_400_000).toISOString(),
      endsAt: new Date(Date.parse(now) + 86_400_000).toISOString(),
      overageCreditsConsumed: 0,
    };
    const writer = createCountStore(pools.catalog, slot, () => now);
    await writer.retainUsage({
      remainingCredits: 100_000 - 49_996,
      totalCredits: 100_000,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: period,
    } as ProviderUsageSnapshot);
    // An earlier in-period debit with no complete result, older than the usage lag: uncertain U = 1.
    await pools.catalog.query(
      `INSERT INTO catalog_scope_sync_count_history (event_id,account_slot,event_kind,quote_id,query_key,scope_record_id,count_kind,payload,recorded_at)
      VALUES ($1,$2,'debit',$3,$4,'scope-elsewhere','cards','{}'::jsonb,$5::timestamptz)`,
      [
        crypto.randomUUID(),
        slot,
        crypto.randomUUID(),
        "f".repeat(64),
        new Date(Date.parse(now) - 31 * 60_000).toISOString(),
      ],
    );
    const reserve = {
      runId: "synthetic-dispatch",
      startsAt: period.startsAt,
      endsAt: period.endsAt,
      observedAt: now,
      credits: 0,
    };
    const replica = (parentValue: string) => {
      const store = createCountStore(pools.catalog, slot, () => now);
      const send = vi.fn(async () => ({
        totalCount: 121,
        pageSize: 100,
        returnedPage: 1 as const,
        returnedItemCount: 100,
        observedAt: now,
      }));
      const targets = ([unitKey, sealedUnitKey] as const).map((key) => {
        const kind = key === unitKey ? ("cards" as const) : ("sealed" as const);
        return {
          scopeRecordId: `scope-${parentValue}`,
          query: scrydexCountQuery({
            environment: "staging",
            accountRevision: "runtime",
            productDomain: "one-piece",
            profileKey: "one-piece-card-print-source-observation",
            profileVersion: "2026.06.22",
            unitKey: key,
            kind,
            languageCode: "en",
            parentValue,
          }),
          source: null,
          blocked: false,
        };
      });
      const engine = createCountAcquisition({
        ledger: {
          ...store,
          admit: (quote, owner, authority, gate) => store.admit(pools.catalog, quote, owner, authority, gate),
          admitPeriod: (quote, owner, gate) => store.admitPeriod(pools.catalog, quote, owner, gate),
          approve: (id, fingerprint, owner) => store.approve(pools.catalog, id, fingerprint, owner),
          claim: (quote, target, owner, authority, executionId, gate) =>
            store.claim(pools.catalog, quote, target, owner, authority, executionId, gate),
          end: (quoteId, executionId, owner, state) => store.end(pools.catalog, quoteId, executionId, owner, state),
        },
        resolve: async () => ({ membershipFingerprint: `synthetic-${parentValue}`, targets }),
        send,
        allowed: () => true,
        now: () => now,
      });
      return { engine, send };
    };
    const a = replica("OP01");
    const b = replica("OP02");
    const qa = await a.engine.quote({ selection: {}, owner: "synthetic" });
    const qb = await b.engine.quote({ selection: {}, owner: "synthetic" });
    expect([qa.plannedCredits, qb.plannedCredits]).toEqual([2, 2]);
    const acquire = (side: typeof a, quote: typeof qa) =>
      side.engine.acquire({
        quoteId: quote.quoteId,
        fingerprint: quote.fingerprint,
        owner: "synthetic",
        admission: "whole-quote",
        period: { reserve, runId: "synthetic-dispatch" },
      });
    const results = await Promise.allSettled([acquire(a, qa), acquire(b, qb)]);
    const admitted = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    // 49,996 + 1 + 2 admits; the loser sees that run's two credits once (allocation or debits): 49,996 + 3 + 2.
    expect(admitted[0]).toMatchObject({
      state: "complete",
      periodDecision: { admitted: true, consumedCredits: 49_996, unreflectedCredits: 1, plannedCredits: 2 },
    });
    const refusal = refused[0] as CountPeriodCapRefused;
    expect(refusal).toBeInstanceOf(CountPeriodCapRefused);
    expect(refusal.decision).toMatchObject({ admitted: false, unreflectedCredits: 3, plannedCredits: 2 });
    expect(a.send.mock.calls.length + b.send.mock.calls.length).toBe(2);
    expect((await writer.periodLedger("synthetic-dispatch")).durableCredits).toBe(3);
  });
  it.each([0, 1])("server cap %s is durable and cannot replay", async (cap) => {
    const f = await setup();
    const quote = await f.engine.quote({ selection: {}, owner: "synthetic", cap });
    await f.engine.acquire({ quoteId: quote.quoteId, fingerprint: quote.fingerprint, owner: "synthetic" });
    await f.engine.acquire({ quoteId: quote.quoteId, fingerprint: quote.fingerprint, owner: "synthetic" });
    expect(f.send).toHaveBeenCalledTimes(cap);
    expect(await f.store.history()).toHaveLength(cap);
  });
  describe("retained usage authority is the most conservative checked view of the latest period", () => {
    const day = 86_400_000;
    const period = (startsMs: number, endsMs: number, overageCreditsConsumed = 0) => ({
      startsAt: new Date(startsMs).toISOString(),
      endsAt: new Date(endsMs).toISOString(),
      overageCreditsConsumed,
    });
    const current = () => period(Date.parse(now) - day, Date.parse(now) + day);
    const at = (msBeforeNow: number) => new Date(Date.parse(now) - msBeforeNow).toISOString();
    const usage = (
      observedAt: string,
      remainingCredits: number,
      options: {
        totalCredits?: number;
        billingPeriod?: ReturnType<typeof period> | null;
        attemptState?: ProviderUsageSnapshot["attemptState"];
        attemptedAt?: string;
      } = {},
    ) =>
      ({
        remainingCredits,
        totalCredits: options.totalCredits ?? 123,
        observedAt,
        attemptState: options.attemptState ?? "checked",
        attemptedAt: options.attemptedAt ?? observedAt,
        billingPeriod: options.billingPeriod === undefined ? current() : options.billingPeriod,
      }) as ProviderUsageSnapshot;
    const failed = (attemptedAt: string, lastCheckedAt: string) =>
      usage(lastCheckedAt, 0, { attemptState: "unavailable", attemptedAt, billingPeriod: null });
    const gate = async (store: ReturnType<typeof createCountStore>) => {
      const { snapshot } = await store.periodLedger("synthetic-run");
      return {
        allowance: snapshot.allowance,
        balance: snapshot.balance,
        overage: snapshot.period?.overageCreditsConsumed ?? null,
      };
    };
    const store = () => createCountStore(pools.catalog, slot, () => now);

    it("keeps the authority when a replica re-retains an older cached observation", async () => {
      const counts = store();
      const total = { totalCredits: 50_000 };
      await counts.retainUsage(usage(at(2_000), 49_987, total));
      await counts.retainUsage(usage(at(1_000), 49_986, total));
      const newer = await counts.authority();
      expect(newer).toMatchObject({ headroom: 49_986, allowed: true });
      await counts.retainUsage(usage(at(2_000), 49_987, total));
      expect(await counts.authority()).toEqual(newer);
    });

    it("keeps the quote's fingerprint for newer equivalent evidence", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(2_000), 123));
      const before = await counts.authority();
      await counts.retainUsage(usage(at(500), 123));
      expect(await counts.authority()).toEqual(before);
    });

    it("takes a lower balance stamped earlier by a skewed replica clock", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(1_000), 123));
      const before = await counts.authority();
      expect(before).toMatchObject({ headroom: 123, allowed: true });
      await counts.retainUsage(usage(at(1_500), 0));
      const after = await counts.authority();
      expect(after).toMatchObject({ headroom: 0, allowed: true });
      expect(after.fingerprint).not.toBe(before.fingerprint);
      expect(await gate(counts)).toEqual({ allowance: 123, balance: 0, overage: 0 });
    });

    it("takes more overage stamped earlier and keeps it for the period", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(1_000), 123));
      await counts.retainUsage(usage(at(1_500), 123, { billingPeriod: { ...current(), overageCreditsConsumed: 9 } }));
      expect((await counts.authority()).headroom).toBe(0);
      expect(await gate(counts)).toEqual({ allowance: 123, balance: 0, overage: 9 });
      await counts.retainUsage(usage(at(500), 123));
      expect((await counts.authority()).headroom).toBe(0);
      expect((await gate(counts)).overage).toBe(9);
    });

    it("never restores a balance after a lower one at equal or later stamps", async () => {
      const counts = store();
      const stamp = at(1_000);
      await counts.retainUsage(usage(stamp, 123));
      await counts.retainUsage(usage(stamp, 0));
      await counts.retainUsage(usage(stamp, 123));
      expect((await counts.authority()).headroom).toBe(0);
      await counts.retainUsage(usage(at(500), 123));
      expect((await counts.authority()).headroom).toBe(0);
      expect((await gate(counts)).balance).toBe(0);
    });

    it("never raises headroom with a stale allowance, in either order", async () => {
      const lowFirst = store();
      await lowFirst.retainUsage(usage(at(1_000), 100, { totalCredits: 1_000 }));
      await lowFirst.retainUsage(usage(at(1_500), 49_000, { totalCredits: 50_000 }));
      // The lowest allowance less the highest consumption (1,000) leaves nothing.
      expect(await lowFirst.authority()).toMatchObject({ headroom: 0, allowed: true });
      expect(await gate(lowFirst)).toEqual({ allowance: 1_000, balance: 0, overage: 0 });
      await resetMultiContextTestSchemas(pools);
      await pools.catalog.query(catalogModule.schemaSql);
      const highFirst = store();
      await highFirst.retainUsage(usage(at(1_000), 49_000, { totalCredits: 50_000 }));
      await highFirst.retainUsage(usage(at(1_500), 0, { totalCredits: 1_000 }));
      expect(await highFirst.authority()).toMatchObject({ headroom: 0, allowed: true });
      expect(await gate(highFirst)).toEqual({ allowance: 1_000, balance: 0, overage: 0 });
    });

    it("refuses contradictory evidence that consumed more than the lowest allowance", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(1_000), 1_000, { totalCredits: 50_000 }));
      await counts.retainUsage(usage(at(1_500), 0, { totalCredits: 100 }));
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      expect((await gate(counts)).balance).toBeNull();
    });

    it("keeps authority closed after a failure until a strictly newer success", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(2_000), 123));
      await counts.retainUsage(failed(at(1_000), at(2_000)));
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      expect(await gate(counts)).toMatchObject({ allowance: null, balance: null });
      // An older check, or one stamped at the failure, never reopens authority.
      await counts.retainUsage(usage(at(1_500), 100));
      await counts.retainUsage(usage(at(1_000), 100));
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await counts.retainUsage(usage(at(500), 100));
      expect(await counts.authority()).toMatchObject({ headroom: 100, allowed: true });
    });

    it("reopens after 0, a failure and an older cached 123 only at the lowest balance", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(2_000), 0));
      await counts.retainUsage(failed(at(1_500), at(2_000)));
      await counts.retainUsage(usage(at(3_000), 123));
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await counts.retainUsage(usage(at(500), 123));
      expect(await counts.authority()).toMatchObject({ headroom: 0, allowed: true });
    });

    it("counts a periodless check toward the latest period and never an earlier period", async () => {
      const counts = store();
      const previous = period(Date.parse(now) - 31 * day, Date.parse(now) - day / 2);
      const next = period(Date.parse(now) - day / 2, Date.parse(now) + 29 * day);
      const total = { totalCredits: 50_000 };
      await counts.retainUsage(usage(at(1_000), 0, { ...total, billingPeriod: next }));
      await counts.retainUsage(usage(at(800), 50_000, { ...total, billingPeriod: null }));
      await counts.retainUsage(usage(at(500), 50_000, { ...total, billingPeriod: previous }));
      // The periodless check is incomplete, so it also closes authority until a complete one.
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await counts.retainUsage(usage(at(400), 50_000, { ...total, billingPeriod: next }));
      expect(await counts.authority()).toMatchObject({ headroom: 0, allowed: true });
      expect(await gate(counts)).toEqual({ allowance: 50_000, balance: 0, overage: 0 });
    });

    it("starts over in a new billing period, where usage legitimately resets", async () => {
      const counts = store();
      const previous = period(Date.parse(now) - 31 * day, Date.parse(now) - day / 2);
      const next = period(Date.parse(now) - day / 2, Date.parse(now) + 29 * day);
      await counts.retainUsage(usage(at(day), 0, { billingPeriod: { ...previous, overageCreditsConsumed: 4 } }));
      await counts.retainUsage(usage(at(1_000), 123, { billingPeriod: next }));
      const reset = await counts.authority();
      expect(reset).toMatchObject({ headroom: 123, allowed: true });
      expect(await gate(counts)).toEqual({ allowance: 123, balance: 123, overage: 0 });
      await counts.retainUsage(usage(at(500), 0, { billingPeriod: previous }));
      expect(await counts.authority()).toEqual(reset);
    });

    it("holds the overage the real adapter reports without an allowance, from a skewed replica", async () => {
      const counts = store();
      const { startsAt, endsAt } = current();
      const replica = (data: Record<string, unknown>, skewMs: number) =>
        createScrydexOnePieceProviderAdapter({
          fetch: vi.fn<typeof globalThis.fetch>(async () =>
            Response.json({ data: { ...data, period_start: startsAt, period_end: endsAt } }),
          ),
          credentials: { apiKey: "synthetic-usage-key", teamId: "synthetic-usage-team" },
          now: () => new Date(Date.parse(now) - skewMs),
          onUsageObserved: counts.retainUsage,
        });
      await replica(
        { credits_remaining: 123, total_credits_consumed: 0, overage_credits_consumed: 0 },
        1_000,
      ).getUsageSnapshot();
      const before = await counts.authority();
      expect(before).toMatchObject({ headroom: 123, allowed: true });
      // Scrydex reports no allowance once overage starts; this replica's clock runs 500 ms behind.
      await replica(
        { credits_remaining: 0, total_credits_consumed: 132, overage_credits_consumed: 9 },
        1_500,
      ).getUsageSnapshot();
      // Without an allowance the read is incomplete. Stamped before the last complete read it
      // does not close authority, but its overage is held and leaves no headroom.
      const after = await counts.authority();
      expect(after).toMatchObject({ headroom: 0, allowed: true });
      expect(after.fingerprint).not.toBe(before.fingerprint);
      // Stamped after the last complete read it closes authority until a newer complete read.
      await replica(
        { credits_remaining: 0, total_credits_consumed: 133, overage_credits_consumed: 10 },
        500,
      ).getUsageSnapshot();
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await counts.retainUsage(usage(at(100), 123));
      expect(await counts.authority()).toMatchObject({ headroom: 0, allowed: true });
      expect(await gate(counts)).toEqual({ allowance: 123, balance: 0, overage: 10 });
    });

    it("holds the consumption the real adapter reports without a remaining balance", async () => {
      const { startsAt, endsAt } = current();
      const replica = (counts: ReturnType<typeof store>, data: Record<string, unknown>, skewMs: number) =>
        createScrydexOnePieceProviderAdapter({
          fetch: vi.fn<typeof globalThis.fetch>(async () =>
            Response.json({ data: { ...data, period_start: startsAt, period_end: endsAt } }),
          ),
          credentials: { apiKey: "synthetic-usage-key", teamId: "synthetic-usage-team" },
          now: () => new Date(Date.parse(now) - skewMs),
          onUsageObserved: counts.retainUsage,
        }).getUsageSnapshot();
      const healthy = { credits_remaining: 123, total_credits_consumed: 49_877, overage_credits_consumed: 0 };
      const consumedOnly = { total_credits_consumed: 50_000, overage_credits_consumed: 0 };

      // An older-stamped read: authority stays open, at no headroom, with a new fingerprint.
      const older = store();
      await replica(older, healthy, 1_000);
      const before = await older.authority();
      expect(before).toMatchObject({ headroom: 123, allowed: true });
      await replica(older, consumedOnly, 1_500);
      const after = await older.authority();
      expect(after).toMatchObject({ headroom: 0 });
      expect(after.fingerprint).not.toBe(before.fingerprint);

      // A newer-stamped read closes; a later clean read with stale values reopens at zero.
      await resetMultiContextTestSchemas(pools);
      await pools.catalog.query(catalogModule.schemaSql);
      const newer = store();
      await replica(newer, healthy, 1_000);
      await replica(newer, consumedOnly, 500);
      expect(await newer.authority()).toMatchObject({ headroom: null, allowed: false });
      await newer.retainUsage(usage(at(100), 123, { totalCredits: 50_000 }));
      expect(await newer.authority()).toMatchObject({ headroom: 0, allowed: true });
      const rows = await pools.catalog.query<{ used: string | null }>(
        "SELECT payload->>'usedCredits' AS used FROM catalog_scope_sync_count_history WHERE event_kind='usage' ORDER BY position",
      );
      expect(rows.rows.map((row) => row.used)).toEqual(["49877", "50000", null]);
    });

    it("retains the live usage read import planning makes", async () => {
      const counts = store();
      const { startsAt, endsAt } = current();
      const adapter = (data: Record<string, unknown>) =>
        createScrydexOnePieceProviderAdapter({
          fetch: vi.fn<typeof globalThis.fetch>(async () =>
            Response.json({ data: { ...data, period_start: startsAt, period_end: endsAt } }),
          ),
          credentials: { apiKey: "synthetic-usage-key", teamId: "synthetic-usage-team" },
          now: () => new Date(now),
          onUsageObserved: counts.retainUsage,
        });
      await adapter({
        credits_remaining: 123,
        total_credits_consumed: 0,
        overage_credits_consumed: 0,
      }).getUsageSnapshot();
      const before = await counts.authority();
      expect(before).toMatchObject({ headroom: 123, allowed: true });
      await adapter({ credits_remaining: 0, total_credits_consumed: 132, overage_credits_consumed: 9 })
        .planImport({
          unitKey: SCRYDEX_ONE_PIECE_SET_REFERENCE_DATA_UNIT_KEY,
          scopeKey: "set-reference",
          values: { expansionId: "synthetic-op-01" },
        })
        .catch(() => undefined);
      const after = await counts.authority();
      expect(after).toMatchObject({ headroom: null, allowed: false });
      expect(after.fingerprint).not.toBe(before.fingerprint);
      await counts.retainUsage(usage(at(-100), 123));
      expect(await gate(counts)).toEqual({ allowance: 123, balance: 0, overage: 9 });
    });

    it("keeps a failure closed through an incomplete check and keeps its adverse values", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(3_000), 123));
      await counts.retainUsage(failed(at(2_000), at(3_000)));
      await counts.retainUsage({ ...usage(at(1_000), 50), totalCredits: null } as ProviderUsageSnapshot);
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await counts.retainUsage(usage(at(500), 123));
      expect(await counts.authority()).toMatchObject({ headroom: 50, allowed: true });
    });

    it("never brings a reset forward when an overlapping report shortens the period", async () => {
      const counts = store();
      const held = period(Date.parse(now) - 10 * day, Date.parse(now) + 10 * day);
      const shortened = { ...held, endsAt: new Date(Date.parse(now) - day).toISOString() };
      const fromShortened = period(Date.parse(shortened.endsAt), Date.parse(now) + 20 * day);
      const total = { totalCredits: 50_000 };
      await counts.retainUsage(usage(at(3_000), 0, { ...total, billingPeriod: held }));
      await counts.retainUsage(usage(at(2_000), 0, { ...total, billingPeriod: shortened }));
      await counts.retainUsage(usage(at(1_000), 50_000, { ...total, billingPeriod: fromShortened }));
      expect((await counts.authority()).headroom).not.toBe(50_000);
      const latest = await pools.catalog.query<{ resets: string }>(
        "SELECT payload->>'resetsAt' AS resets FROM catalog_scope_sync_count_usage_authority",
      );
      expect(Date.parse(latest.rows[0]!.resets)).toBeGreaterThanOrEqual(Date.parse(held.endsAt));
    });

    it("folds history in numeric position order", async () => {
      const counts = store();
      await pools.catalog.query("ALTER TABLE catalog_scope_sync_count_history ALTER COLUMN position RESTART WITH 998");
      await counts.retainUsage(usage(at(3_000), 123));
      await counts.retainUsage(usage(at(2_000), 100));
      await counts.retainUsage(usage(at(1_000), 50));
      // A rebuild folds 998..1001 in one read; text order would end at 999.
      await pools.catalog.query("DELETE FROM catalog_scope_sync_count_usage_authority");
      await counts.retainUsage(usage(at(500), 123));
      const folded = await pools.catalog.query<{ folded: string }>(
        "SELECT folded_through::text AS folded FROM catalog_scope_sync_count_usage_authority",
      );
      expect(folded.rows).toEqual([{ folded: "1001" }]);
      expect((await counts.authority()).headroom).toBe(50);
    });

    it("persists each repeated failure with its own attempt time, so a rebuild keeps authority closed", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(3_000), 123));
      await counts.retainUsage(failed(at(2_500), at(3_000)));
      await counts.retainUsage(usage(at(2_000), 123));
      // The identical failed payload again, attempted later than the reopening check.
      await counts.retainUsage(failed(at(1_000), at(3_000)));
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await pools.catalog.query("DELETE FROM catalog_scope_sync_count_usage_authority");
      await counts.retainUsage(usage(at(1_500), 123));
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      const rows = await pools.catalog.query<{ attempted: string | null }>(
        "SELECT payload->>'attemptedAt' AS attempted FROM catalog_scope_sync_count_history WHERE event_kind='usage' ORDER BY position",
      );
      expect(rows.rows.map((row) => row.attempted)).toEqual([at(3_000), at(2_500), at(2_000), at(1_000), at(1_500)]);
    });

    it("folds rows an older-version replica appended without updating the authority", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(2_000), 123));
      expect((await counts.authority()).headroom).toBe(123);
      // The previous writer's protocol: lock, append the payload, no authority row update.
      await pools.catalog.query(
        `INSERT INTO catalog_scope_sync_count_history (event_id,account_slot,event_kind,payload,recorded_at)
        VALUES ('synthetic-old-writer',$1,'usage',$2::jsonb,$3::timestamptz)`,
        [
          slot,
          JSON.stringify({
            remainingCredits: 0,
            totalCredits: 123,
            observedAt: at(1_000),
            attemptState: "checked",
            billingPeriod: current(),
          }),
          at(1_000),
        ],
      );
      // Readers fold the unfolded row without waiting for the next retention.
      expect(await counts.authority()).toMatchObject({ headroom: 0, allowed: true });
      expect((await gate(counts)).balance).toBe(0);
      await counts.retainUsage(usage(at(500), 123));
      expect((await counts.authority()).headroom).toBe(0);
      const folded = await pools.catalog.query<{ folded: string; last: string }>(
        `SELECT a.folded_through::text AS folded,
          (SELECT max(position)::text FROM catalog_scope_sync_count_history WHERE event_kind='usage') AS last
        FROM catalog_scope_sync_count_usage_authority a`,
      );
      expect(folded.rows).toEqual([{ folded: folded.rows[0]!.last, last: folded.rows[0]!.last }]);
    });

    it("never resets for an overlapping period, only for one that starts at the held end", async () => {
      const counts = store();
      const held = current();
      await counts.retainUsage(usage(at(2_000), 0, { totalCredits: 50_000, billingPeriod: held }));
      const shifted = { ...held, startsAt: new Date(Date.parse(held.startsAt) + 1).toISOString() };
      await counts.retainUsage(usage(at(1_000), 50_000, { totalCredits: 50_000, billingPeriod: shifted }));
      expect(await counts.authority()).toMatchObject({ headroom: 0, allowed: true });
      const nextPeriod = period(Date.parse(held.endsAt), Date.parse(held.endsAt) + 30 * day);
      await counts.retainUsage(usage(at(500), 50_000, { totalCredits: 50_000, billingPeriod: nextPeriod }));
      expect(await counts.authority()).toMatchObject({ headroom: 50_000, allowed: true });
    });

    it("replays retained history for a slot whose usage predates the authority row", async () => {
      const counts = store();
      await counts.retainUsage(usage(at(2_000), 123));
      await counts.retainUsage(usage(at(1_500), 0));
      await pools.catalog.query("DELETE FROM catalog_scope_sync_count_usage_authority");
      // Without the row authority is closed; the next retention replays history first.
      expect(await counts.authority()).toMatchObject({ headroom: null, allowed: false });
      await counts.retainUsage(usage(at(500), 123));
      expect(await counts.authority()).toMatchObject({ headroom: 0, allowed: true });
    });
  });
  it("different quotes/replicas racing one exact query commit one debit and send", async () => {
    const f = await setup(1);
    const replica = await setup(1);
    const a = await f.engine.quote({ selection: {}, owner: "synthetic" });
    const b = await replica.engine.quote({ selection: {}, owner: "synthetic" });
    await Promise.allSettled([
      f.engine.acquire({ quoteId: a.quoteId, fingerprint: a.fingerprint, owner: "synthetic" }),
      replica.engine.acquire({ quoteId: b.quoteId, fingerprint: b.fingerprint, owner: "synthetic" }),
    ]);
    expect(f.send.mock.calls.length + replica.send.mock.calls.length).toBe(1);
    expect(await f.store.history()).toHaveLength(1);
    const restart = await setup(1);
    expect((await restart.engine.quote({ selection: {}, owner: "synthetic" })).plannedCredits).toBe(0);
  });
  it("different exact queries cannot race shared account headroom or replenish from lag", async () => {
    const f = await setup(1);
    const a = await f.engine.quote({ selection: {}, owner: "synthetic" });
    const { fingerprint: _fingerprint, ...value } = a;
    const bValue = {
      ...value,
      quoteId: crypto.randomUUID(),
      targets: [{ ...a.targets[0]!, query: scrydexCountQuery({ ...f.query, parentValue: "OP02" }) }],
    };
    const b = { ...bValue, fingerprint: countFingerprint(bValue) };
    await f.store.saveQuote(b, "synthetic");
    await f.store.approve(pools.catalog, a.quoteId, a.fingerprint, "synthetic");
    await f.store.approve(pools.catalog, b.quoteId, b.fingerprint, "synthetic");
    const results = await Promise.allSettled([
      f.store.claim(pools.catalog, a, a.targets[0]!, "synthetic", a.authority),
      f.store.claim(pools.catalog, b, b.targets[0]!, "synthetic", b.authority),
    ]);
    expect(results.filter((result) => result.status === "fulfilled" && result.value)).toHaveLength(1);
    await f.store.retainUsage({
      remainingCredits: 1,
      totalCredits: 1,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: usagePeriod,
    } as ProviderUsageSnapshot);
    expect((await f.store.authority()).headroom).toBe(0);
  });
  it("lost debit COMMIT acknowledgement sends nothing and cannot re-arm after TTL", async () => {
    let loseCommit = false;
    const pool: PgTransactionalPool = {
      query: pools.catalog.query.bind(pools.catalog),
      connect: async () => {
        const client = await pools.catalog.connect();
        return {
          release: client.release.bind(client),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            const value = await client.query<Row>(sql, values);
            if (sql === "COMMIT" && loseCommit) {
              loseCommit = false;
              throw new Error("synthetic lost COMMIT acknowledgement");
            }
            return value;
          },
        };
      },
    };
    const f = await setup(2, pool);
    const quote = await f.engine.quote({ selection: {}, owner: "synthetic" });
    await f.store.approve(pool, quote.quoteId, quote.fingerprint, "synthetic");
    loseCommit = true;
    await expect(f.store.claim(pool, quote, quote.targets[0]!, "synthetic", quote.authority)).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.store.history())[0]?.outcome).toBe("uncertain");
    now = new Date(Date.parse(now) + 901_000).toISOString();
    expect(await f.store.blocked(f.query)).toBe(true);
  });
  it("additive upgrade is idempotent and preserves failed/expired debits", async () => {
    const f = await setup();
    const quote = await f.engine.quote({ selection: {}, owner: "synthetic" });
    await f.store.approve(pools.catalog, quote.quoteId, quote.fingerprint, "synthetic");
    const debit = await f.store.claim(pools.catalog, quote, quote.targets[0]!, "synthetic", quote.authority);
    await f.store.result(debit!, quote.quoteId, f.query, "failed", null);
    for (const migration of catalogCountHistorySchemaMigrations)
      for (const sql of migration.statements) await pools.catalog.query(sql);
    expect((await f.store.history())[0]?.outcome).toBe("failed");
    expect((await f.store.retainedQuote(quote)).state).toBe("failed");
    now = new Date(Date.parse(now) + 901_000).toISOString();
    expect(await f.store.history()).toHaveLength(1);
  });
  it.each([
    ["completed", 30 * 60 * 1000 + 1, 3],
    ["completed", 30 * 60 * 1000, 3],
    ["completed", 30 * 60 * 1000 - 1, 1],
    ["running", 31 * 60 * 1000, 1],
    ["queued", 31 * 60 * 1000, 1],
  ])("%s batch updated %s ms before usage leaves headroom %s", async (status, age, headroom) => {
    const f = await setup(3);
    await pools.catalog.query(
      `INSERT INTO catalog_scope_sync_batches (batch_id, selection,budget,plan_fingerprint,preview,status,event_context,updated_at)
      VALUES ('synthetic-old','{}','{"creditedProviderRequestLimits":{"scrydex":2}}','synthetic','{}',$1,'{}',$2::timestamptz)`,
      [status, new Date(Date.parse(now) - age).toISOString()],
    );
    expect((await f.store.authority()).headroom).toBe(headroom);
  });
  it("settled count spend ages into provider usage without double-debiting or ratcheting headroom", async () => {
    const f = await setup(3);
    const quote = await f.engine.quote({ selection: {}, owner: "synthetic" });
    await f.engine.acquire({ quoteId: quote.quoteId, fingerprint: quote.fingerprint, owner: "synthetic" });
    expect((await f.store.authority()).headroom).toBe(2);
    now = new Date(Date.parse(now) + 30 * 60 * 1000).toISOString();
    await f.store.retainUsage({
      remainingCredits: 2,
      totalCredits: 3,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: usagePeriod,
    } as ProviderUsageSnapshot);
    expect((await f.store.authority()).headroom).toBe(2);
    const next = await f.engine.quote({ selection: {}, owner: "synthetic" });
    await f.engine.acquire({ quoteId: next.quoteId, fingerprint: next.fingerprint, owner: "synthetic" });
    expect((await f.store.authority()).headroom).toBe(1);
    now = new Date(Date.parse(now) + 30 * 60 * 1000 + 1).toISOString();
    await f.store.retainUsage({
      remainingCredits: 1,
      totalCredits: 3,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: usagePeriod,
    } as ProviderUsageSnapshot);
    expect((await f.store.authority()).headroom).toBe(1);
    expect(await f.store.history()).toHaveLength(2);
  });
  it("database-ahead clock skew cannot hide or extend a debit stamped by the store clock", async () => {
    const dbTime = await pools.catalog.query<{ now: Date }>("SELECT now() AS now");
    now = new Date(dbTime.rows[0]!.now.getTime() - 5 * 60 * 1000).toISOString();
    const f = await setup();
    const quote = await f.engine.quote({ selection: {}, owner: "synthetic" });
    await f.engine.acquire({ quoteId: quote.quoteId, fingerprint: quote.fingerprint, owner: "synthetic" });
    expect(await f.store.history()).toMatchObject([{ debitedAt: now, outcome: "complete" }]);
    expect(await f.store.blocked(f.query)).toBe(true);
    now = new Date(Date.parse(now) + 901_000).toISOString();
    expect(await f.store.blocked(f.query)).toBe(false);
    expect(await f.store.history()).toHaveLength(1);
  });
  it("closed invalid and stale usage keeps headroom unavailable", async () => {
    const f = await setup(3);
    now = new Date(Date.parse(now) + 901_000).toISOString();
    expect((await f.store.authority()).headroom).toBeNull();
    await f.store.retainUsage({
      remainingCredits: -1,
      totalCredits: 3,
      observedAt: now,
      attemptState: "checked",
      billingPeriod: usagePeriod,
    } as ProviderUsageSnapshot);
    expect((await f.store.authority()).headroom).toBeNull();
  });
  it.each(["fresh", "stale"])(
    "AC4/AC5 real planner with %s count confirms independently of headroom on a single connection",
    async (freshness) => {
      const single = createPgPool(catalogUrl, { max: 1, connectionTimeoutMillis: 3_000 });
      onTestFinished(() => closeMultiContextTestPools({ catalog: single }));
      const f = await setup(10, single);
      const profiles = createCatalogProviderIntegrationProfileVersionStore(single);
      await profiles.seedProfileVersions();
      await pools.catalog.query(
        `INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name,lifecycle_status) VALUES ('scope-synthetic','one-piece','set','one-piece-set','ref-synthetic','OP01','Synthetic','active')`,
      );
      await pools.catalog.query(
        `INSERT INTO catalog_provider_scope_mappings (mapping_id,scope_record_id,provider_key,unit_key,set_id,set_name,confidence,review_status,policy_version) VALUES ('mapping-synthetic','scope-synthetic','scrydex',$1,'OP01','Synthetic Set','exact','accepted','synthetic'), ('mapping-synthetic-sealed','scope-synthetic','scrydex',$2,'OP01','Synthetic Set','exact','accepted','synthetic')`,
        [unitKey, sealedUnitKey],
      );
      // Derived envelope from c6127099375; card items below are synthetic and never cached as complete.
      const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
        new URL(String(input)).pathname.endsWith("/usage")
          ? Response.json({
              data: {
                credits_remaining: 100,
                total_credits_consumed: 0,
                overage_credits_consumed: 0,
                period_start: "2026-01-01T00:00:00Z",
                period_end: "2027-01-01T00:00:00Z",
              },
            })
          : Response.json({
              count: 100,
              data: Array.from({ length: 100 }, () => ({})),
              page: 1,
              page_size: 100,
              total_count: 121,
            }),
      );
      const options = {
        fetch,
        baseUrl: "http://127.0.0.1/onepiece/v1",
        credentials: { apiKey: "synthetic", teamId: "synthetic" },
        now: () => new Date(now),
        profileVersions: profiles,
        countReader: f.store,
        countEnvironment: "test",
        countAccountRevision: "runtime",
        cacheStore: createPgCatalogProviderOptionQueryCacheStore(single),
      };
      const counts = createScopeSyncCountRuntime({
        pool: single,
        store: f.store,
        environment: "test",
        accountRevision: "runtime",
        profiles,
        adapterOptions: options,
        now: () => now,
      });
      const selection = { mode: "ids" as const, scopeRecordIds: ["scope-synthetic"] };
      const quote = await counts.quoteCounts({ selection, context });
      expect(fetch).not.toHaveBeenCalled();
      expect(quote.plannedCredits).toBe(2);
      expect(
        (await counts.acquireCounts({ quoteId: quote.quoteId, fingerprint: quote.fingerprint, context })).state,
      ).toBe("complete");
      expect(fetch).toHaveBeenCalledTimes(2);
      await pools.catalog.query("DELETE FROM catalog_scope_sync_count_history WHERE event_kind='usage'");
      await pools.catalog.query("DELETE FROM catalog_scope_sync_count_usage_authority");
      await pools.catalog.query(
        `INSERT INTO catalog_scope_sync_batches (batch_id,selection,budget,plan_fingerprint,preview,status,event_context,updated_at)
      VALUES ('synthetic-old','{}','{"creditedProviderRequestLimits":{"scrydex":100}}','synthetic','{}','completed','{}',$1::timestamptz)`,
        [new Date(Date.parse(now) - 31 * 60 * 1000).toISOString()],
      );
      expect((await f.store.authority()).headroom).toBeNull();
      const adapter = createScrydexOnePieceProviderAdapter(options);
      const enqueue = vi.fn();
      const runtime = createScopeSyncBatchRuntime({
        db: single,
        now: () => now,
        counts,
        enqueueCatalogSyncRun: enqueue,
        getCatalogSyncRun: vi.fn(),
        cancelIntegrationJob: vi.fn(),
        previewCatalogSyncScope: async (input) =>
          previewCatalogSyncProviderParticipation({
            ...input,
            acceptedScopeMappings: input.acceptedScopeMappings ?? [],
            providerProfileVersions: await profiles.listProfileVersions(),
            providerAdapterRegistry: new ProviderAdapterRegistry([adapter]),
          }),
      });
      const preview = await runtime.preview({
        selection,
        budget: { creditedProviderRequestLimits: { scrydex: 10 } },
        context,
      });
      expect(preview.providerRequestEstimates.scrydex).toBe(4);
      expect(preview.counts.providerUnits).toBe(2);
      expect(preview.blockers).toEqual([]);
      if (freshness === "stale") {
        now = new Date(Date.parse(now) + 901_000).toISOString();
        await f.store.retainUsage({
          remainingCredits: 100,
          totalCredits: 100,
          observedAt: now,
          attemptState: "checked",
          billingPeriod: usagePeriod,
        } as ProviderUsageSnapshot);
        expect((await f.store.authority()).allowed).toBe(true);
        await expect(
          runtime.confirm({ selection, budget: preview.budget, planFingerprint: preview.planFingerprint, context }),
        ).rejects.toThrow();
      } else {
        const batch = await runtime.confirm({
          selection,
          budget: preview.budget,
          planFingerprint: preview.planFingerprint,
          context,
        });
        expect(batch.status).toBe("queued");
        expect(batch.units).toHaveLength(1);
        expect(batch.preview.counts.providerUnits).toBe(2);
      }
      expect(fetch.mock.calls.filter(([url]) => !String(url).includes("/usage"))).toHaveLength(2);
      expect(
        (await pools.catalog.query("SELECT batch_id FROM catalog_scope_sync_batches WHERE batch_id <> 'synthetic-old'"))
          .rows,
      ).toHaveLength(freshness === "fresh" ? 1 : 0);
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
});
