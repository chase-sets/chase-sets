import { describe, expect, it, vi } from "vitest";
import { syntheticReferenceRecordEvents } from "../../source-observations/api/seeding/synthetic-display-identity-queryable";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryResult, PgQueryable } from "@chase-sets/event-core-postgres";
import { buildDiscoverySearchItemProjectionHandlers } from "../../../../discovery/features/search/read-model/projection";
import type { CatalogItemCommand } from "../domain/domain";
import { buildCatalogItemProjectionHandlers } from "./projection";
import {
  DISPLAY_IDENTITY_ITEM_INPUT_EVENT_TYPES,
  enqueueCatalogItemDisplayIdentityRecomputeWork,
  getCatalogItemDisplayIdentityRecomputeHealth,
  processCatalogItemDisplayIdentityRecomputeBatch,
  purgeCompletedCatalogItemDisplayIdentityRecomputeWork,
} from "./display-identity-recompute";

describe("display identity recomputation work", () => {
  it("persists changed identity and publishes one item-level fact", async () => {
    const published = commandHandler();
    const afterPersist = vi.fn(async () => undefined);
    const persistedWrites: unknown[][] = [];
    const publicationMarks: unknown[][] = [];
    const statusUpdates: string[] = [];
    const db = recomputeDb({ existingHash: "old-hash", persistedWrites, publicationMarks, statusUpdates });

    const result = await processCatalogItemDisplayIdentityRecomputeBatch(db, published, { actor: "test" } as never, {
      limit: 10,
      afterPersist,
    });

    expect(result).toMatchObject({
      selected: 1,
      processed: 1,
      changed: 1,
      unchanged: 0,
      missing: 0,
      failed: 0,
    });
    expect(persistedWrites).toHaveLength(1);
    expect(publicationMarks).toEqual([["cat_1", "en", persistedWrites[0]?.[7], expect.any(String)]]);
    expect(statusUpdates).toEqual(["running", "completed"]);
    expect(published).toHaveBeenCalledTimes(1);
    expect(afterPersist).toHaveBeenCalledWith("cat_1");
    expect(published).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: "catalog.item-cat_1",
        command: expect.objectContaining({
          type: "RecordCatalogItemDisplayIdentity",
          catalogItemId: "cat_1",
          title: "Pikachu 58/102",
          subtitle: "Base Set",
          displayTemplateKey: "pokemon-card",
          displayIdentityHash: persistedWrites[0]?.[7],
          resolverVersion: 3,
          resolutionStatus: "resolved",
          missingTokens: [],
        }),
      }),
    );
  });

  it("neither publishes nor rewrites the identity when the resolved hash is unchanged", async () => {
    const firstDb = recomputeDb({ existingHash: null });
    const first = await processCatalogItemDisplayIdentityRecomputeBatch(firstDb, commandHandler(), {} as never);
    const hash = firstDb.persistedWrites[0]?.[7] as string;

    const published = commandHandler();
    const db = recomputeDb({
      existingHash: hash,
      lastPublishedHash: hash,
      lastPublishedCopy: { language_code: "en", title: "Pikachu 58/102", subtitle: "Base Set" },
    });

    const result = await processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never);

    expect(result).toMatchObject({ selected: 1, processed: 1, changed: 0, unchanged: 1, failed: 0 });
    expect(published).not.toHaveBeenCalled();
    expect(db.persistedWrites).toHaveLength(0);
  });

  it("does not publish again when only resolver inputs changed and buyers would see the same words", async () => {
    const published = commandHandler();
    const publicationMarks: unknown[][] = [];
    const queries: string[] = [];
    const db = recomputeDb({
      existingHash: "hash-before-an-unrelated-field-changed",
      lastPublishedHash: "hash-before-an-unrelated-field-changed",
      lastPublishedCopy: { language_code: "en", title: "Pikachu 58/102", subtitle: "Base Set" },
      publicationMarks,
      queries,
    });

    const result = await processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never);

    expect(result).toMatchObject({ processed: 1, changed: 0, unchanged: 1, failed: 0 });
    expect(published).not.toHaveBeenCalled();
    expect(db.persistedWrites).toHaveLength(1);
    expect(queries.filter((sql) => sql.includes("FROM event_store_events") && sql.includes("LIMIT 1"))).toHaveLength(1);
    // The new hash is recorded. No publication time is given, because nothing was published.
    const hash = db.persistedWrites[0]?.[7] as string;
    expect(publicationMarks).toEqual([["cat_1", "en", hash, null]]);
  });

  it("publishes when other words are public, whatever hash is recorded as published", async () => {
    const firstDb = recomputeDb({ existingHash: null });
    await processCatalogItemDisplayIdentityRecomputeBatch(firstDb, commandHandler(), {} as never);
    const hash = firstDb.persistedWrites[0]?.[7] as string;

    // A slower worker published "Pikachu" later and could not record it.
    const published = commandHandler();
    const db = recomputeDb({
      existingHash: hash,
      lastPublishedHash: hash,
      lastPublishedCopy: { language_code: "en", title: "Pikachu", subtitle: "Base Set" },
    });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      changed: 1,
      unchanged: 0,
    });
    expect(published).toHaveBeenCalledTimes(1);
  });

  it("records what it published even when the stored row has taken newer words since", async () => {
    const queries: string[] = [];
    const db = recomputeDb({ existingHash: null, queries });

    await processCatalogItemDisplayIdentityRecomputeBatch(db, commandHandler(), {} as never);

    const record = queries.find((sql) => sql.includes("SET last_published_display_identity_hash"))!;
    expect(record).not.toContain("AND display_identity_hash =");
  });

  it.each([
    ["published", {}],
    [
      "found the public words right",
      { lastPublishedCopy: { language_code: "en", title: "Pikachu 58/102", subtitle: "Base Set" } },
    ],
    ["failed after publishing", { failure: "late failure" }],
    ["was refused by the event store", { refusal: "stream moved, or its commit was lost" }],
  ])("queues an item once more when its worker %s and had lost its claim", async (_case, options) => {
    const { failure, refusal, ...rest } = options as {
      failure?: string;
      refusal?: string;
      lastPublishedCopy?: { language_code: string; title: string; subtitle: string | null };
    };
    const db = recomputeDb({ existingHash: null, ...rest });
    const publish = refusal
      ? vi.fn(async () => {
          db.takeOver();
          throw Object.assign(new Error(refusal), { code: "concurrency_conflict" });
        })
      : commandHandler();

    await processCatalogItemDisplayIdentityRecomputeBatch(db, publish, {} as never, {
      afterPersist: async () => {
        db.takeOver();
        if (failure) throw new Error(failure);
      },
    });

    expect(db.requeues).toEqual([["cat_1"]]);
    expect(db.work.status).toBe("pending");
  });

  it.each([
    ["pending", []],
    ["item removed", []],
    ["purged", [["cat_1"]]],
  ])("after losing its claim, treats an item whose work is %s as needing the queueing %j", async (status, requeues) => {
    const db = recomputeDb({ existingHash: null });

    await processCatalogItemDisplayIdentityRecomputeBatch(db, commandHandler(), {} as never, {
      afterPersist: async () => {
        db.work.status = status;
      },
    });

    expect(db.requeues).toEqual(requeues);
  });

  it("does not publish words when its claim is already gone", async () => {
    const published = commandHandler();
    const db = recomputeDb({
      existingHash: null,
      onQuery: (sql) => {
        if (sql.includes("'catalog.catalog-item.display-identity-resolved'")) db.takeOver();
      },
    });

    await processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never);

    expect(published).not.toHaveBeenCalled();
    expect(db.requeues).toEqual([["cat_1"]]);
  });

  it.each([
    [14, { postponed: 1, failed: 0, newFailures: 0 }],
    [15, { postponed: 0, failed: 1, newFailures: 1 }],
  ])("after %i postponements in its record, putting an item back again gives %o", async (postponements, outcome) => {
    const writes: unknown[][] = [];
    const db = recomputeDb({
      existingHash: null,
      postponements,
      pendingWrites: writes,
      versions: { row: "3", input: "4", stream: "4" },
    });

    await expect(
      processCatalogItemDisplayIdentityRecomputeBatch(db, commandHandler(), {} as never),
    ).resolves.toMatchObject(outcome);

    expect(writes).toHaveLength(1);
    expect(writes[0]?.[2]).toBe(
      outcome.failed ? "Postponed too many times: the item's row has not taken its newest change." : undefined,
    );
  });

  it("asks whether its sources are current after choosing the items and before claiming any", async () => {
    const queries: string[] = [];
    const db = recomputeDb({ existingHash: null, queries });

    await processCatalogItemDisplayIdentityRecomputeBatch(db, commandHandler(), {} as never, {
      sourcesAreCurrent: async () => {
        queries.push("CHECK");
        return true;
      },
    });

    expect(queries[0]).toContain("FROM catalog_item_display_identity_recompute_work");
    expect(queries[1]).toBe("CHECK");
    expect(queries[2]).toContain("SET status = 'running'");
  });

  it("claims nothing while its sources are not current", async () => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: null });

    await expect(
      processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never, {
        sourcesAreCurrent: async () => false,
      }),
    ).resolves.toMatchObject({ processed: 0, postponed: 0, failed: 0 });

    expect(published).not.toHaveBeenCalled();
    expect(db.work.status).toBe("pending");
  });

  it("leaves an item that was queued again after it was chosen for a later pass", async () => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: null });

    // The change that queued it may be newer than the check, so the check says
    // nothing about it.
    await expect(
      processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never, {
        sourcesAreCurrent: async () => {
          db.work.queuedAt = "queued-again";
          return true;
        },
      }),
    ).resolves.toMatchObject({ selected: 1, processed: 0, failed: 0 });

    expect(published).not.toHaveBeenCalled();
    expect(db.work.status).toBe("pending");
  });

  it("postpones an item whose row has not taken its newest change yet", async () => {
    const published = commandHandler();
    const queries: string[] = [];
    const db = recomputeDb({ existingHash: null, queries, versions: { row: "3", input: "4", stream: "4" } });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      processed: 0,
      postponed: 1,
      failed: 0,
      newFailures: 0,
    });

    expect(published).not.toHaveBeenCalled();
    expect(db.persistedWrites).toHaveLength(0);
    expect(db.work.status).toBe("pending");
    // Waiting is not a failure: the attempt is not counted and no error is written.
    const postponed = queries.at(-1)!.replace(/\s+/g, " ");
    expect(postponed).toContain("attempts = GREATEST(attempts - 1, 0)");
    expect(postponed).toContain("postponements = postponements + 1");
    expect(postponed).not.toContain("last_error");
  });

  it.each([
    ["later events that do not change its words", { row: "4", input: "4", stream: "9" }, 9],
    ["a row from before versions were recorded", { row: "0", input: "4", stream: "4" }, 4],
  ])("publishes against the stream version it checked, with %s", async (_case, versions, expectedVersion) => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: null, versions });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      changed: 1,
      postponed: 0,
    });

    expect(published).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedVersion }));
  });

  it("postpones an item that changed between the check and the publication", async () => {
    const publicationMarks: unknown[][] = [];
    const db = recomputeDb({ existingHash: null, publicationMarks });
    const refuse = vi.fn(async () => {
      throw Object.assign(new Error("Expected stream version does not match."), { code: "concurrency_conflict" });
    });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, refuse, {} as never)).resolves.toMatchObject({
      processed: 0,
      postponed: 1,
      failed: 0,
    });

    expect(refuse).toHaveBeenCalledTimes(1);
    expect(publicationMarks).toEqual([]);
    expect(db.work.status).toBe("pending");
  });

  it("knows every item event that changes a column the resolver reads", async () => {
    const statements: string[] = [];
    const handlers = buildCatalogItemProjectionHandlers({
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 0 };
      },
    } as never);
    const data = { itemId: "cat_1", title: "Title", subtitle: null, description: "" };
    const inputEventTypes: string[] = [];
    for (const [type, handler] of Object.entries(handlers)) {
      statements.length = 0;
      await handler!(buildTransportEvent(type, data, { streamId: "catalog.item-cat_1" } as never));
      const itemWrites = statements.filter((sql) => /(INSERT INTO|UPDATE) catalog_items\b/.test(sql));
      if (
        itemWrites.some((sql) => /\b(language_code|title|subtitle|blueprint_id|field_values|category_ids)\b/.test(sql))
      ) {
        inputEventTypes.push(type);
        expect(itemWrites.join(), type).toContain("source_stream_version");
      }
    }

    expect([...DISPLAY_IDENTITY_ITEM_INPUT_EVENT_TYPES].sort()).toEqual(inputEventTypes.sort());
  });

  it("keeps the retry delay of a failing item that is queued again, for at most 15 minutes", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));

    await enqueueCatalogItemDisplayIdentityRecomputeWork({ query } as never, ["cat_1"], "catalog-item-changed");

    const sql = (query.mock.calls as unknown as [string][])[0]![0].replace(/\s+/g, " ");
    expect(sql).toContain("attempts = CASE WHEN work.status = 'completed' THEN 0 ELSE work.attempts END");
    expect(sql).toContain("last_error = CASE WHEN work.status = 'completed' THEN NULL ELSE work.last_error END");
    expect(sql).toContain(
      "CASE WHEN work.last_error IS NOT NULL THEN LEAST(work.available_at, now() + interval '15 minutes') END",
    );
  });

  it("queues an item with a settle delay that repeated changes cannot extend past its limit", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));

    await enqueueCatalogItemDisplayIdentityRecomputeWork({ query } as never, ["cat_1"], "catalog-item-changed");

    const sql = (query.mock.calls as unknown as [string][])[0]![0].replace(/\s+/g, " ");
    expect(sql).toContain("'pending', 0, NULL, now() + interval '2 minutes', now(), NULL");
    expect(sql).toContain("LEAST(EXCLUDED.available_at, work.created_at + interval '15 minutes')");
    expect(sql).toContain("created_at = CASE WHEN work.status = 'completed' THEN now() ELSE work.created_at END");
  });

  it.each([
    ["first", null, 1],
    ["same", "append refused", 0],
    ["different", "template missing", 1],
  ])("counts a %s failure of an item as new only when it says something new", async (_case, lastError, newFailures) => {
    const queries: string[] = [];
    const db = recomputeDb({ existingHash: null, lastError, queries });
    const handler = vi.fn(async () => {
      throw new Error("append refused");
    });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, handler, {} as never)).resolves.toMatchObject({
      failed: 1,
      newFailures,
    });

    const failure = queries.find((sql) => sql.includes("SET status = 'pending'"))!.replace(/\s+/g, " ");
    expect(failure).toContain("available_at = now() + interval '1 minute' * power(2, LEAST(attempts - 1, 8))");
  });

  it.each([
    ["title", { language_code: "en", title: "Pikachu", subtitle: "Base Set" }],
    ["subtitle", { language_code: "en", title: "Pikachu 58/102", subtitle: null }],
    ["language", { language_code: "ja", title: "Pikachu 58/102", subtitle: "Base Set" }],
  ])("publishes when the %s differs from the last published fact", async (_field, lastPublishedCopy) => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: "old-hash", lastPublishedHash: "old-hash", lastPublishedCopy });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      changed: 1,
    });

    expect(published).toHaveBeenCalledTimes(1);
  });

  it("stops claiming items once the pass has used its time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const statusUpdates: string[] = [];
      const db = recomputeDb({ existingHash: null, statusUpdates, itemIds: ["cat_1", "cat_2"] });

      const result = await processCatalogItemDisplayIdentityRecomputeBatch(db, commandHandler(), {} as never, {
        maxDurationMs: 10_000,
        afterPersist: async () => void vi.setSystemTime(Date.now() + 10_000),
      });

      expect(result).toMatchObject({ selected: 2, processed: 1, failed: 0 });
      expect(statusUpdates).toEqual(["running", "completed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes when admin projection already persisted the resolved hash before publication", async () => {
    const firstDb = recomputeDb({ existingHash: null });
    await processCatalogItemDisplayIdentityRecomputeBatch(firstDb, commandHandler(), {} as never);
    const hash = firstDb.persistedWrites[0]?.[7] as string;

    const published = commandHandler();
    const publicationMarks: unknown[][] = [];
    const db = recomputeDb({ existingHash: hash, lastPublishedHash: null, publicationMarks });

    const result = await processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never);

    expect(result).toMatchObject({ selected: 1, processed: 1, changed: 1, unchanged: 0, failed: 0 });
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "RecordCatalogItemDisplayIdentity",
          displayIdentityHash: hash,
        }),
      }),
    );
    expect(publicationMarks).toEqual([["cat_1", "en", hash, expect.any(String)]]);
  });

  it("propagates the template-resolved Catalog display identity into Discovery search rows", async () => {
    const publishedCommands: CatalogItemCommand[] = [];
    const published = vi.fn(async (input: { command: CatalogItemCommand }) => {
      publishedCommands.push(input.command);
      return { state: null, version: 1, newEvents: [], storedEvents: [] } as never;
    });
    const db = recomputeDb({ existingHash: null });

    const result = await processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never);

    expect(result).toMatchObject({ processed: 1, changed: 1, failed: 0 });
    expect(publishedCommands).toHaveLength(1);
    const command = publishedCommands[0];
    expect(command).toMatchObject({
      type: "RecordCatalogItemDisplayIdentity",
      title: "Pikachu 58/102",
      subtitle: "Base Set",
      displayTemplateKey: "pokemon-card",
    });

    const discoveryDb = new DiscoverySearchProjectionDb();
    const handlers = buildDiscoverySearchItemProjectionHandlers(discoveryDb);
    await handlers["catalog.catalog-item.display-identity-resolved"]?.(displayIdentityEventFromCommand(command));

    expect(discoveryDb.searchCatalogItems.get("cat_1")).toMatchObject({
      title: "Pikachu 58/102",
      subtitle: "Base Set",
    });
    expect(discoveryDb.searchItems.get("cat_1")).toMatchObject({
      title: "Pikachu 58/102",
      subtitle: "Base Set",
      titleSearchText: "Pikachu 58/102",
      subtitleSearchText: "Base Set",
    });
  });

  it("summarizes recomputation health for operators", async () => {
    const db = {
      async query<T>(sql: string): Promise<{ rows: T[] }> {
        if (sql.includes("GROUP BY status")) {
          return {
            rows: [
              { status: "pending", count: "3" },
              { status: "running", count: "1" },
              { status: "completed", count: "8" },
            ] as T[],
          };
        }

        return {
          rows: [
            {
              pending_with_error: "2",
              oldest_pending_at: "2026-06-06T12:00:00.000Z",
              last_completed_at: "2026-06-06T11:00:00.000Z",
              latest_failure_message: "resolver failed",
            },
          ] as T[],
        };
      },
    };

    await expect(getCatalogItemDisplayIdentityRecomputeHealth(db)).resolves.toEqual({
      pending: 3,
      running: 1,
      completed: 8,
      pendingWithError: 2,
      oldestPendingAt: "2026-06-06T12:00:00.000Z",
      lastCompletedAt: "2026-06-06T11:00:00.000Z",
      latestFailureMessage: "resolver failed",
    });
  });

  it("purges only completed recomputation work older than the retention cutoff", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const db = {
      async query<T>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[]; rowCount: number }> {
        calls.push({ sql, params: params ?? [] });
        return { rows: [], rowCount: 7 };
      },
    };

    await expect(
      purgeCompletedCatalogItemDisplayIdentityRecomputeWork(db, {
        completedBefore: "2026-06-01T00:00:00.000Z",
      }),
    ).resolves.toBe(7);

    expect(calls[0]?.sql).toContain("status = 'completed'");
    expect(calls[0]?.sql).toContain("completed_at < $1");
    expect(calls[0]?.sql).not.toContain("status IN");
    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
  });

  it("skips processing when a concurrent worker wins the pending-to-running transition", async () => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: null, claimRowCount: 0 });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      selected: 1,
      processed: 0,
      changed: 0,
      unchanged: 0,
      missing: 0,
      failed: 0,
    });

    expect(db.persistedWrites).toHaveLength(0);
    expect(published).not.toHaveBeenCalled();
  });

  it("takes back an item whose worker stopped longer ago than the running lease", async () => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: null, work: { status: "running", ageMinutes: 16 } });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      selected: 1,
      processed: 1,
      changed: 1,
      failed: 0,
    });

    expect(published).toHaveBeenCalledTimes(1);
    expect(db.work.status).toBe("completed");
  });

  it("leaves an item alone while another worker may still be processing it", async () => {
    const published = commandHandler();
    const db = recomputeDb({ existingHash: null, work: { status: "running", ageMinutes: 14 } });

    await expect(processCatalogItemDisplayIdentityRecomputeBatch(db, published, {} as never)).resolves.toMatchObject({
      selected: 0,
      processed: 0,
    });

    expect(published).not.toHaveBeenCalled();
    expect(db.work).toMatchObject({ status: "running", ageMinutes: 14 });
  });
});

function commandHandler() {
  return vi.fn(async () => ({ state: null, version: 1, newEvents: [], storedEvents: [] }) as never);
}

class DiscoverySearchProjectionDb implements PgQueryable {
  public readonly searchCatalogItems = new Map<string, Record<string, unknown>>([["cat_1", discoveryCatalogItemRow()]]);
  public readonly searchItems = new Map<string, Record<string, unknown>>();

  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    if (sql.includes("discovery_search_item_identity_terms")) return { rows: [], rowCount: 1 };
    if (sql.includes("SELECT slug FROM discovery_search_catalog_items")) {
      const row = this.searchCatalogItems.get(String(values[0]));
      return { rows: (row ? [{ slug: row.slug }] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("UPDATE discovery_search_catalog_items") && sql.includes("title = $5")) {
      this.searchCatalogItems.set(String(values[0]), {
        ...this.searchCatalogItems.get(String(values[0])),
        slug: values[1],
        language_code: values[2],
        title_i18n: JSON.parse(String(values[3])),
        title: values[4],
        subtitle_i18n: values[5] === null ? null : JSON.parse(String(values[5])),
        subtitle: values[6],
        updated_at: values[7],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO discovery_slug_redirects")) {
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT * FROM discovery_search_catalog_items")) {
      const row = this.searchCatalogItems.get(String(values[0]));
      return { rows: (row ? [row] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("INSERT INTO discovery_search_items")) {
      this.searchItems.set(String(values[0]), {
        catalogItemId: values[0],
        slug: values[1],
        languageCode: values[2],
        title: values[4],
        subtitle: values[6],
        titleSearchText: values[25],
        subtitleSearchText: values[26],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_search_product_contents")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("discovery_search_product_contents") && sql.includes("SELECT")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("DELETE FROM discovery_search_items")) {
      return { rows: [], rowCount: 0 };
    }

    // Discovery's market signal lock and refresh around a live search write.
    if (
      sql.includes("pg_advisory_xact_lock") ||
      (sql.includes("UPDATE discovery_search_items") && sql.includes("lowest_price_amount"))
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (
      sql.includes("discovery_search_catalog_categories") ||
      sql.includes("discovery_search_catalog_blueprints") ||
      sql.includes("discovery_search_catalog_fields") ||
      sql.includes("discovery_search_catalog_reference_records") ||
      sql.includes("discovery_search_catalog_blueprint_dimensions")
    ) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unexpected query: ${sql}`);
  }
}

function discoveryCatalogItemRow(): Record<string, unknown> {
  return {
    catalog_item_id: "cat_1",
    slug: "old-title-cat-1",
    language_code: "en",
    title_i18n: { defaultLocale: "en", values: { en: "Old Title" } },
    title: "Old Title",
    subtitle_i18n: null,
    subtitle: null,
    description_i18n: { defaultLocale: "en", values: { en: "Description" } },
    description: "Description",
    blueprint_id: null,
    status: "active",
    field_values: [],
    category_ids: [],
    tags: [],
    image_urls: [],
    product_asset_sets: [],
    image_fallback: null,
    resolved_aliases: {},
    updated_at: "2026-06-06T00:00:00.000Z",
  };
}

function displayIdentityEventFromCommand(command: CatalogItemCommand): TransportEvent {
  if (command.type !== "RecordCatalogItemDisplayIdentity") {
    throw new Error(`Expected display identity command, received ${command.type}`);
  }

  return buildTransportEvent(
    "catalog.catalog-item.display-identity-resolved",
    {
      catalogItemId: command.catalogItemId,
      languageCode: command.languageCode ?? "en",
      title: command.title,
      subtitle: command.subtitle ?? null,
      displayTemplateKey: command.displayTemplateKey ?? null,
      displayTemplateTargetKind: command.displayTemplateTargetKind ?? null,
      displayTemplateTargetId: command.displayTemplateTargetId ?? null,
      displayIdentityHash: command.displayIdentityHash,
      resolverVersion: command.resolverVersion,
      resolvedAt: command.resolvedAt,
    },
    {
      id: "evt_display_identity",
      streamId: `catalog.item-${command.catalogItemId}`,
      streamVersion: 2,
      globalPosition: "2",
      tenantId: "tnt_1",
      audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
      timing: { occurredAt: command.resolvedAt, recordedAt: command.resolvedAt },
    },
  );
}

function recomputeDb(options: {
  existingHash?: string | null;
  lastPublishedHash?: string | null;
  lastPublishedCopy?: { language_code: string; title: string; subtitle: string | null };
  itemIds?: readonly string[];
  persistedWrites?: unknown[][];
  publicationMarks?: unknown[][];
  statusUpdates?: string[];
  queries?: string[];
  onQuery?: (sql: string) => void;
  claimRowCount?: number;
  lastError?: string | null;
  postponements?: number;
  /** The values of each write that puts work back, whether postponed or failed. */
  pendingWrites?: unknown[][];
  work?: { status: "pending" | "running"; ageMinutes: number };
  versions?: { row: string; input: string; stream: string };
}) {
  const persistedWrites = options.persistedWrites ?? [];
  const publicationMarks = options.publicationMarks ?? [];
  const statusUpdates = options.statusUpdates ?? [];
  const requeues: unknown[] = [];
  const versions = options.versions ?? { row: "1", input: "1", stream: "1" };
  const work: { status: string; ageMinutes: number; claimedAt: string | null; queuedAt: string } = {
    ...(options.work ?? { status: "pending", ageMinutes: 0 }),
    claimedAt: null,
    queuedAt: "queued",
  };
  // Reads the lease from the query, so a query without one only finds pending work.
  const isDue = (sql: string, params: readonly unknown[] = []) =>
    work.status === "pending" ||
    (work.status === "running" &&
      sql.includes("status = 'running' AND") &&
      work.ageMinutes * 60_000 >= Number(params[1]));
  const holdsClaim = (sql: string, params: readonly unknown[] = []) =>
    work.status === "running" && (!sql.includes("updated_at = $2") || work.claimedAt === params[1]);

  return {
    persistedWrites,
    requeues,
    work,
    takeOver() {
      Object.assign(work, { status: "running", ageMinutes: 0, claimedAt: "claimed-by-another-worker" });
    },
    async query<T>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[]; rowCount: number }> {
      options.queries?.push(sql);
      options.onQuery?.(sql);
      if (sql.includes("INSERT INTO catalog_item_display_identity_recompute_work")) {
        requeues.push(params?.[0]);
        work.status = "pending";
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("work.status AS work_status")) {
        const rows =
          work.status === "item removed" ? [] : [{ work_status: work.status === "purged" ? null : work.status }];
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes("SELECT 1 FROM catalog_item_display_identity_recompute_work")) {
        const rows = holdsClaim(sql, params) ? [{}] : [];
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes("FROM catalog_item_display_identity_recompute_work")) {
        const rows = isDue(sql, params)
          ? (options.itemIds ?? ["cat_1"]).map((id) => ({ catalog_item_id: id, queued_at: work.queuedAt }))
          : [];
        return { rows: rows as T[], rowCount: rows.length };
      }

      if (sql.includes("'catalog.catalog-item.display-identity-resolved'")) {
        const rows = options.lastPublishedCopy ? [options.lastPublishedCopy] : [];
        return { rows: rows as T[], rowCount: rows.length };
      }

      if (sql.includes("SET status = 'running'")) {
        statusUpdates.push("running");
        const queuedAgain = sql.includes("updated_at = $3") && params?.[2] !== work.queuedAt;
        if (options.claimRowCount === 0 || queuedAgain || !isDue(sql, params)) {
          return { rows: [], rowCount: 0 };
        }
        Object.assign(work, { status: "running", ageMinutes: 0, claimedAt: "claimed-by-this-worker" });
        const claim = {
          claimed_at: work.claimedAt,
          last_error: options.lastError ?? null,
          postponements: options.postponements ?? 0,
        };
        return { rows: [claim] as T[], rowCount: 1 };
      }

      if (sql.includes("SET status = 'completed'")) {
        statusUpdates.push("completed");
        const rowCount = holdsClaim(sql, params) ? 1 : 0;
        if (rowCount) work.status = "completed";
        return { rows: [], rowCount };
      }

      if (sql.includes("SET status = 'pending'")) {
        statusUpdates.push("failed");
        options.pendingWrites?.push([...(params ?? [])]);
        const rowCount = holdsClaim(sql, params) ? 1 : 0;
        if (rowCount) work.status = "pending";
        return { rows: [], rowCount };
      }

      if (/FROM catalog_items\b/.test(sql)) {
        return {
          rows: [
            {
              catalog_item_id: params?.[0],
              source_stream_version: versions.row,
              resolver_input_version: versions.input,
              stream_version: versions.stream,
              language_code: "en",
              title: "Pikachu",
              subtitle: null,
              blueprint_id: "bpr_pokemon",
              category_ids: [],
              field_values: [
                { fieldId: "fld_name", value: "Pikachu" },
                { fieldId: "fld_number", value: "58" },
                { fieldId: "fld_expansion", value: { referenceId: "ref_base" } },
              ],
            },
          ] as T[],
          rowCount: 1,
        };
      }

      if (sql.includes("FROM catalog_item_display_identities")) {
        return options.existingHash
          ? {
              rows: [
                {
                  display_identity_hash: options.existingHash,
                  last_published_display_identity_hash: options.lastPublishedHash ?? null,
                },
              ] as T[],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 };
      }

      if (sql.includes("INSERT INTO catalog_item_display_identities")) {
        persistedWrites.push([...(params ?? [])]);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("last_published_display_identity_hash")) {
        publicationMarks.push([...(params ?? [])]);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM catalog_fields")) {
        return {
          rows: [
            { field_id: "fld_name", key: "card-name" },
            { field_id: "fld_number", key: "card-number" },
            { field_id: "fld_expansion", key: "expansion" },
          ] as T[],
          rowCount: 3,
        };
      }

      if (sql.includes("FROM catalog_display_templates")) {
        return {
          rows: [
            {
              key: "pokemon-card",
              target_kind: "blueprint",
              target_id: "bpr_pokemon",
              priority: 10,
              title_template: "{field.card-name} {field.card-number}/102",
              subtitle_template: "{reference.expansion.name}",
              required_field_keys: ["card-name", "card-number", "expansion"],
            },
          ] as T[],
          rowCount: 1,
        };
      }

      if (sql.includes("AS reference_event")) {
        return {
          rows: [
            {
              reference_record_id: "ref_base",
              type_key: "expansion",
              key: "base-set",
              name: "Base Set",
              attributes: {},
              relationships: [],
              status: "active",
            },
          ].flatMap(syntheticReferenceRecordEvents) as T[],
          rowCount: 1,
        };
      }

      return { rows: [], rowCount: 0 };
    },
  };
}
