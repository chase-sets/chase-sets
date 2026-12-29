import {
  createSavedListRuntime,
  type SavedListLineOperation,
  type SavedListProductSelection,
  type SavedListVisibility,
} from "@chase-sets/collections/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { TypedUlid } from "@chase-sets/primitives/typed-ids";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

/** Plain Products have no Blueprint, so their one Product has no options. */
export const plain = (n: number): SavedListProductSelection => ({
  catalogItemId: id("cat", n),
  productId: `${id("cat", n)}::` as SavedListProductSelection["productId"],
  selectedOptions: [],
});
export const plainItems = 40;

const [condition, finish, edition] = [id("dim", 1), id("dim", 2), id("dim", 3)];
const [nearMint, played, foil, matte, first, reprint] = [1, 2, 3, 4, 5, 6].map((n) => id("opt", n)) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
export const options = { condition, finish, edition, nearMint, played, foil, matte, first, reprint };
/** Finish applies to near mint only, and foil only to a first edition. Edition may be left out. */
export const configured = (
  chosen: Readonly<{ condition?: string; finish?: string; edition?: string }>,
  item = id("cat", 101),
): SavedListProductSelection => {
  const parts = [
    [condition, chosen.condition],
    [finish, chosen.finish],
    [edition, chosen.edition],
  ] as const;
  return {
    catalogItemId: item,
    productId:
      `${item}::${parts.map(([dimension, option]) => `${dimension}:${option ?? "-"}`).join("|")}` as SavedListProductSelection["productId"],
    selectedOptions: parts.flatMap(([dimensionId, optionId]) => (optionId ? [{ dimensionId, optionId }] : [])),
  };
};
export const items = {
  configured: id("cat", 101),
  archived: id("cat", 102),
  removed: id("cat", 103),
  draft: id("cat", 104),
  withoutBlueprint: id("cat", 105),
  unreadableRules: id("cat", 106),
  missing: id("cat", 199),
} as const;

export const lists = {
  binder: id("svl", 1),
  shared: id("svl", 2),
  archived: id("svl", 3),
  empty: id("svl", 4),
  stranger: id("svl", 5),
  recovery: id("svl", 6),
  /** The first of the plain ones that fill the pages. */
  filler: 11,
  fillers: 26,
} as const;

export const guests = {
  /** Has one addition that was kept before owners were fingerprinted, one claimed and one expired. */
  legacy: "anon_legacy_guest_of_the_parity_test",
  legacyActive: id("sli", 1),
  legacyClaimed: id("sli", 2),
  legacyExpired: id("sli", 3),
  legacyDue: id("sli", 4),
} as const;

/** How many guest additions one guest may keep in ten minutes: enough for the limit of 20 kept at once. */
export const captures = 24;

export async function seedCollections(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const callers = await seedCallers(api.pools.auth, api.pools.identity);
    await seedPolicies(api.pools["platform-operations"]);
    await seedCatalog(api.pools.catalog, api.pools.collections);
    const titles = await seedLists(api.pools.collections);
    await api.sync("collections");
    await seedReadModels(api.pools.collections);
    await seedGuests(api.pools.collections);
    return { callers: callers.callers, secrets: [...callers.tokens, ...titles, guests.legacy] };
  } finally {
    await api.close();
  }
}

async function seedPolicies(operations: PgTransactionalPool) {
  const from = "2026-12-01T00:00:00.000Z";
  await insert(operations, "platform_policy_documents", {
    document_id: id("pol", 1),
    policy_key: "platform-operations.rate-limits",
    context_name: "platform-operations",
    schema_summary: "rate limits",
    status: "active",
    value: {
      incidentMultiplier: 1,
      surfaces: {
        "collections.saved-list.anonymous-capture": { max: captures, windowMs: 600_000, disabled: false },
      },
    },
    effective_from: from,
    created_at: from,
    updated_at: from,
  });
}

async function seedCatalog(catalog: PgTransactionalPool, collections: PgTransactionalPool) {
  const rule = (dimensionId: string, required: boolean, allowedOptionIds: readonly string[], appliesWhen: unknown) => ({
    dimensionId,
    required,
    allowedOptionIds,
    appliesWhen,
  });
  const blueprint = (n: number, dimensionRules: unknown, order: readonly string[]) =>
    insert(catalog, "catalog_blueprints", {
      blueprint_id: id("bpr", n),
      key: `blueprint-${n}`,
      name: `Blueprint ${n}`,
      status: "active",
      dimension_rules: dimensionRules,
      canonical_dimension_order: order,
    });
  await blueprint(
    1,
    [
      rule(finish, true, [foil, matte], [{ dimensionId: condition, optionIds: [nearMint] }]),
      rule(condition, true, [nearMint, played], []),
      rule(edition, false, [first, reprint], []),
    ],
    [condition, finish, edition],
  );
  await blueprint(2, [{ dimensionId: 1 }], [condition]);
  const names = [
    [condition, "Condition", [nearMint, "NM", "Near Mint"], [played, "LP", "Lightly Played"]],
    [finish, "Finish", [foil, "F", "Foil"], [matte, "M", "Matte"]],
    [edition, "Edition", [first, "1E", "First Edition"], [reprint, "RE", "Reprint"]],
  ] as const;
  for (const [dimension, name, ...choices] of names) {
    await insert(catalog, "catalog_dimensions", {
      dimension_id: dimension,
      key: name.toLowerCase(),
      name,
      status: "active",
    });
    // Collections has not heard of the Edition Dimension yet.
    if (dimension !== edition)
      await insert(collections, "collections_catalog_dimensions", { dimension_id: dimension, name });
    for (const [option, code, label] of choices) {
      await insert(catalog, "catalog_dimension_options", {
        option_id: option,
        dimension_id: dimension,
        code,
        label,
        applies_when: option === foil ? [{ dimensionId: edition, optionIds: [first] }] : [],
      });
      if (dimension !== edition)
        await insert(collections, "collections_catalog_dimension_options", {
          option_id: option,
          dimension_id: dimension,
          code,
          label,
        });
    }
  }

  const item = async (catalogItemId: string, title: string, status: string, blueprintId: string | null = null) => {
    await insert(catalog, "catalog_items", {
      catalog_item_id: catalogItemId,
      title,
      status,
      blueprint_id: blueprintId,
    });
    await insert(catalog, "catalog_admin_catalog_item_detail_pages", {
      catalog_item_id: catalogItemId,
      title,
      status,
      blueprint_id: blueprintId,
    });
    await insert(collections, "collections_catalog_items", {
      catalog_item_id: catalogItemId,
      title,
      subtitle: title.endsWith("1") ? null : `Set of ${title}`,
      blueprint_id: blueprintId,
      status,
    });
  };
  for (let n = 1; n <= plainItems; n += 1) await item(id("cat", n), `Card ${n}`, "active");
  await item(items.configured, "Ancient Dragon \u201cR\u00fanir\u201d", "active", id("bpr", 1));
  await item(items.archived, "Archived Card", "archived");
  await item(items.removed, "Removed Card", "removed");
  await item(items.draft, "Draft Card", "draft");
  await item(items.withoutBlueprint, "Orphan Card", "active", id("bpr", 9));
  await item(items.unreadableRules, "Unreadable Card", "active", id("bpr", 2));
}

type Line = Readonly<{
  product: SavedListProductSelection;
  quantity?: number;
  notes?: string;
  tags?: readonly string[];
}>;

async function seedLists(collections: PgTransactionalPool) {
  let minute = 0;
  const savedLists = createSavedListRuntime({
    eventStore: createPostgresEventStore({ pool: collections }),
    // What a list held before its Product was retired stays in it.
    productCatalog: { resolveProduct: async (product) => ({ availability: "active", product }) },
    clock: () => new Date(Date.UTC(2026, 10, 1, 0, (minute += 1))).toISOString(),
  });
  let commands = 0;
  let lines = 0;
  const titles: string[] = [];
  const list = async (
    listId: TypedUlid<"svl">,
    ownerAccountId: TypedUlid<"acc">,
    title: string,
    {
      description = null,
      visibility = null,
      archived = false,
      cover = false,
      contents = [],
    }: Readonly<{
      description?: string | null;
      visibility?: SavedListVisibility | null;
      archived?: boolean;
      cover?: boolean;
      contents?: readonly Line[];
    }> = {},
  ) => {
    titles.push(title);
    const context = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: ownerAccountId },
    } as unknown as EventStoreContext;
    const command = () => ({ commandId: id("slc", ++commands), listId, ownerAccountId }) as const;
    let expectedVersion = (await savedLists.createSavedList({ ...command(), title, description }, context)).savedList
      .version;
    if (contents.length > 0) {
      const operations = contents.map(
        ({ product, quantity = 1, notes, tags }): SavedListLineOperation => ({
          operationId: `seed-${lines + 1}`,
          kind: "add",
          lineId: id("sll", ++lines),
          product,
          trackedQuantity: quantity,
          ...(notes === undefined ? {} : { privateNotes: notes }),
          ...(tags === undefined ? {} : { privateTags: tags }),
        }),
      );
      const added = await savedLists.applyLineChanges({ ...command(), expectedVersion, operations }, context);
      const refused = added.receipt.lineResults.filter(({ status }) => status !== "added");
      if (refused.length > 0) throw new Error(`the seed was refused: ${JSON.stringify(refused)}`);
      expectedVersion = added.savedList.version;
    }
    if (cover)
      expectedVersion = (
        await savedLists.changeCover({ ...command(), expectedVersion, lineId: id("sll", lines) }, context)
      ).savedList.version;
    if (visibility)
      expectedVersion = (await savedLists.changeVisibility({ ...command(), expectedVersion, visibility }, context))
        .savedList.version;
    if (archived) await savedLists.archiveSavedList({ ...command(), expectedVersion }, context);
  };

  await list(lists.binder, accounts.owner, "Binder \u00e9toile", {
    description: "Everything 100% worth keeping_here",
    cover: true,
    contents: [
      { product: plain(1), quantity: 3, notes: "Bought in Ghent", tags: ["trade", "signed"] },
      { product: configured({ condition: nearMint, finish: matte }), quantity: 2 },
      { product: configured({ condition: nearMint, finish: foil, edition: first }) },
      { product: { ...plain(1), catalogItemId: items.archived, productId: `${items.archived}::` as never } },
      { product: { ...plain(1), catalogItemId: items.missing, productId: `${items.missing}::` as never } },
      { product: plain(2), quantity: 1_000_000 },
    ],
  });
  await list(lists.shared, accounts.owner, "For trade", { visibility: "public", contents: [{ product: plain(2) }] });
  await list(lists.archived, accounts.owner, "Sold", { archived: true, contents: [{ product: plain(3) }] });
  await list(lists.empty, accounts.owner, "Empty shelf", { visibility: "unlisted" });
  await list(lists.stranger, accounts.stranger, "Not yours", { contents: [{ product: plain(1) }] });
  await list(lists.recovery, accounts.recovery, "Recovered", { contents: [{ product: plain(1) }] });
  for (let n = 0; n < lists.fillers; n += 1)
    await list(id("svl", lists.filler + n), accounts.owner, `Shelf ${n}`, {
      visibility: (["private", "unlisted", "public"] as const)[n % 3]!,
      archived: n % 5 === 4,
    });
  return titles;
}

/** What only time or an older release leaves in the read models. */
async function seedReadModels(collections: PgTransactionalPool) {
  // Three lists were made in one microsecond, on a page's border too.
  await collections.query(
    `UPDATE collections_saved_list_summaries SET created_at = '2026-11-01T01:00:00.123456Z'
      WHERE list_id = ANY($1)`,
    [[19, 20, 21, 29, 30, 31].map((n) => id("svl", n))],
  );
  await collections.query(
    "UPDATE collections_saved_list_picker SET changed_at = '2026-11-01T02:00:00.654321Z' WHERE list_id = ANY($1)",
    [[lists.binder, id("svl", 12), id("svl", 13)]],
  );
  const estimate = (product: SavedListProductSelection, change: Readonly<Record<string, unknown>> = {}) =>
    insert(collections, "collections_saved_list_market_estimates", {
      catalog_catalog_item_id: product.catalogItemId,
      product_id: product.productId,
      estimate_version: "v1",
      window_started_at: "2026-11-01T00:00:00.000Z",
      window_ended_at: "2026-11-30T00:00:00.000Z",
      amount: "12.34",
      currency_code: "usd",
      band_low_amount: "10.00",
      band_high_amount: "15.55",
      confidence: "high",
      estimated_at: "2026-11-30T01:02:03.456789Z",
      fresh_until: "2030-01-01T00:00:00.000Z",
      disclosure: "public",
      source_global_position: "12345678901234567890",
      recorded_at: "2026-11-30T01:02:04.000Z",
      ...change,
    });
  await estimate(plain(1));
  await estimate(plain(2), { fresh_until: "2026-12-01T00:00:00.5Z", amount: "0.01" });
  await estimate(configured({ condition: nearMint, finish: matte }), {
    confidence: "low",
    band_low_amount: null,
    band_high_amount: null,
  });
  await estimate(configured({ condition: nearMint, finish: foil, edition: first }), { disclosure: "internal" });
  await estimate(
    { ...plain(1), catalogItemId: items.archived, productId: `${items.archived}::` as never },
    {
      currency_code: "eur",
      confidence: "medium",
      disclosure: "account",
      amount: "9999999999.99",
    },
  );
}

async function seedGuests(collections: PgTransactionalPool) {
  const intent = (intentId: string, n: number, change: Readonly<Record<string, unknown>> = {}) =>
    insert(collections, "collections_anonymous_saved_list_intents", {
      intent_id: intentId,
      anonymous_owner_id: guests.legacy,
      source_path: `/search?q=card-${n}`,
      source_surface: "search",
      catalog_catalog_item_id: plain(n).catalogItemId,
      product_id: plain(n).productId,
      add_command_id: id("slc", 900 + n),
      line_id: id("sll", 900 + n),
      expires_at: "2030-01-01T00:00:00.000Z",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: `2026-12-01T00:00:0${n}.000Z`,
      ...change,
    });
  await intent(guests.legacyActive, 1, { product_summary: "Card 1" });
  await intent(guests.legacyClaimed, 2, {
    status: "claimed",
    claimed_account_id: accounts.owner,
    claimed_list_id: lists.binder,
    claimed_tracked_quantity: 1,
    claimed_at: "2026-12-02T00:00:00.000Z",
  });
  await intent(guests.legacyExpired, 3, { status: "expired" });
  await intent(guests.legacyDue, 4, { expires_at: "2026-12-02T00:00:00.000Z" });
}
