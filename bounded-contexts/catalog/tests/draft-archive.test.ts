import { describe, expect, it } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { ZERO_GLOBAL_POSITION, type AppendToStreamInput, type StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createBlueprintRuntime } from "../features/blueprints/api/runtime";
import { createCatalogItemRuntime } from "../features/catalog-items/api/runtime";
import { createCategoryRuntime } from "../features/categories/api/runtime";
import { localizedTextMapFromEnglish } from "../support/runtime-support/common";

type Use = Readonly<{ kind: string; name: string; total: number }>;

const context = {
  tenantId: "tnt_archive" as never,
  audit: { performedByUserId: "usr_archive" as never, forAccountId: "acc_archive" as never },
};
const words = localizedTextMapFromEnglish("Lot");

const kinds = [
  {
    kind: "category",
    stream: "catalog.category-ctg_1",
    event: "catalog.category",
    created: { categoryId: "ctg_1", key: "lot", name: words, description: words, parentCategoryId: null },
    create: createCategoryRuntime,
    command: "ArchiveCategory",
    archivedFrom: ["published", "deprecated"],
    refusal: "Only draft or deprecated categories can be archived.",
  },
  {
    kind: "blueprint",
    stream: "catalog.blueprint-bpr_1",
    event: "catalog.blueprint",
    created: { blueprintId: "bpr_1", key: "lot", name: words, description: words },
    create: createBlueprintRuntime,
    command: "ArchiveBlueprint",
    archivedFrom: ["published", "deprecated"],
    refusal: "Only draft or deprecated blueprints can be archived.",
  },
  {
    kind: "item",
    stream: "catalog.item-cat_1",
    event: "catalog.catalog-item",
    created: { itemId: "cat_1", languageCode: "en", title: words, subtitle: null, description: words },
    create: createCatalogItemRuntime,
    command: "ArchiveCatalogItem",
    archivedFrom: ["published"],
    refusal: "Only draft or active items can be archived.",
  },
] as const;

function harness(of: (typeof kinds)[number], uses: readonly Use[], after: readonly string[] = []) {
  const event = (type: string, payload: object, streamVersion: number) =>
    ({ eventType: `${of.event}.${type}`, payload, streamVersion }) as unknown as StoredEvent;
  const history = [event("created", of.created, 1), ...after.map((type, index) => event(type, {}, index + 2))];
  const appends: AppendToStreamInput[] = [];
  const queries: (readonly unknown[])[] = [];
  const eventStore: EventStore = {
    readStream: async ({ fromVersion = 1 }) => history.filter((one) => one.streamVersion >= fromVersion),
    readAll: async () => [],
    appendToStream: async (input) => {
      appends.push(input);
      return input.events.map((one, index) => ({ ...one, streamVersion: history.length + index + 1 }) as never);
    },
  };
  const db: PgQueryable = {
    query: async <Row>(_sql: string, values: readonly unknown[] = []) => {
      queries.push(values);
      return { rows: uses as unknown as Row[] };
    },
  };
  const { commandHandler } = of.create({
    eventStore,
    db,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
  });
  const archive = () =>
    (commandHandler as unknown as (input: object) => Promise<{ state: { status: string } }>)({
      streamId: of.stream,
      command: { type: of.command },
      context,
    });
  return { archive, appends, queries };
}

describe.each(kinds)("archiving a $kind", (of) => {
  it("archives a draft that nothing published uses, at the version it was checked at", async () => {
    const { archive, appends, queries } = harness(of, []);

    await expect(archive()).resolves.toMatchObject({ state: { status: "archived" } });

    expect(queries).toEqual([[of.stream.replace(/^catalog\.[a-z]+-/, "")]]);
    expect(appends).toHaveLength(1);
    expect(appends[0]).toMatchObject({ expectedVersion: 1, events: [{ eventType: `${of.event}.archived` }] });
  });

  it("refuses a draft that something published uses, and names it", async () => {
    const one = harness(of, [{ kind: "item", name: "Booster Box", total: 1 }]);
    await expect(one.archive()).rejects.toThrow(
      `This draft can't be archived because something published uses it: item "Booster Box".`,
    );

    const many = harness(
      of,
      ["Aether", "Booster Box", "Collector Box"].map((name) => ({ kind: "item", name, total: 5 })),
    );
    await expect(many.archive()).rejects.toThrow(`item "Aether", item "Booster Box", item "Collector Box" and 2 more.`);
    expect([...one.appends, ...many.appends]).toEqual([]);
  });

  it("archives one that was published by its lifecycle alone, whatever uses it", async () => {
    const { archive, appends, queries } = harness(of, [{ kind: "item", name: "Used", total: 1 }], of.archivedFrom);

    await expect(archive()).resolves.toMatchObject({ state: { status: "archived" } });

    expect(queries).toEqual([]);
    expect(appends).toHaveLength(1);
  });

  it("refuses one that is archived already without looking for uses", async () => {
    const { archive, appends, queries } = harness(of, [], ["archived"]);

    await expect(archive()).rejects.toThrow(of.refusal);
    expect(queries).toEqual([]);
    expect(appends).toEqual([]);
  });
});
