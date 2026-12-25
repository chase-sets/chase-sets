import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import {
  AUTH_GUEST_CHECKOUT_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
  resolveRolePermissions,
} from "@chase-sets/auth-context";
import {
  createSavedListRuntime,
  type SavedListLineOperation,
  type SavedListProductSelection,
  type SavedListVisibility,
} from "@chase-sets/collections/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { TypedUlid } from "@chase-sets/primitives/typed-ids";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

/** A fixed id. Its time is in 2023, so it is never taken for one minted during a run. */
export const id = <Prefix extends string>(prefix: Prefix, n: number) =>
  `${prefix}_01H0000000${String(n).padStart(16, "0")}` as TypedUlid<Prefix>;

export const accounts = {
  owner: id("acc", 1),
  stranger: id("acc", 2),
  recovery: id("acc", 3),
  suspended: id("acc", 4),
} as const;

type Headers = Readonly<Record<string, string>>;
/** What a caller may do, and so what a route that needs a signed-in caller answers it. */
type Standing = "allowed" | "forbidden" | "nobody";
export type Caller = Readonly<{ headers: Headers; standing: Standing }>;

const callerNames = [
  "owner",
  "owner by bearer",
  "owner beside cookies nobody can decode",
  "viewer",
  "stranger",
  "recovery",
  "agent",
  "agent of the catalog only",
  "checkout guest",
  "nobody",
  "session behind an empty one",
  "unknown session",
  "expired session",
  "revoked session",
  "superseded session",
  "suspended account",
  "connector",
] as const;
export type CallerName = (typeof callerNames)[number];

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

export type Fixture = Readonly<{
  callers: Readonly<Record<CallerName, Caller>>;
  /** Tokens, titles and guest ids. None of them may be logged. */
  secrets: readonly string[];
}>;

const insert = (db: PgQueryable, table: string, row: Readonly<Record<string, unknown>>) => {
  const names = Object.keys(row);
  return db.query(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(row).map((value) =>
      value !== null && typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value,
    ),
  );
};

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

async function seedCallers(auth: PgTransactionalPool, identity: PgTransactionalPool) {
  const services = authModule.createServices(auth, {});
  const tokens: string[] = [];
  const token = (prefix: string) => {
    const minted = `${prefix}${randomBytes(24).toString("base64url")}`;
    tokens.push(minted);
    return minted;
  };
  const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
  const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
  const context = (user: string, account: string) =>
    ({
      tenantId: "tnt_identity",
      audit: { performedByUserId: user, forAccountId: account },
    }) as unknown as EventStoreContext;

  for (const [name, account] of Object.entries(accounts))
    await insert(auth, "auth_identity_accounts", {
      account_id: account,
      name,
      display_name: name,
      account_type: "personal",
      status: name === "suspended" ? "suspended" : "active",
    });
  const members = [
    [1, accounts.owner, "owner"],
    [2, accounts.owner, "viewer"],
    [3, accounts.stranger, "owner"],
    [4, accounts.recovery, "owner"],
    [5, accounts.suspended, "owner"],
    [6, accounts.owner, "owner"],
  ] as const;
  for (const [n, account, role] of members) {
    await insert(auth, "auth_identity_user_memberships", {
      membership_id: id("mem", n),
      user_id: id("usr", n),
      account_id: account,
      role_key: role,
      role_permissions: resolveRolePermissions(role),
      status: "active",
    });
    await insert(auth, "auth_identity_users", {
      user_id: id("usr", n),
      display_name: `Member ${n}`,
      given_name: "Member",
      family_name: String(n),
      primary_email: `member-${n}@example.test`,
      status: "active",
      contact_methods: [{ type: "email", value: `member-${n}@example.test`, isVerified: true }],
    });
  }

  let sessions = 0;
  const session = async (user: number, expires = inAnHour) => {
    const [, account] = members[user - 1]!;
    const sessionId = id("ses", ++sessions);
    const secret = token("session_");
    await services.sessions.commandHandler({
      streamId: `auth.session-${sessionId}`,
      command: {
        type: "StartSession",
        sessionId,
        userId: id("usr", user),
        accountId: account,
        availableAccountIds: [account],
        authenticationMethod: "passkey",
        expiresAt: inAnHour,
      },
      context: context(id("usr", user), account),
    });
    await insert(auth, "identity_session_tokens", {
      session_id: sessionId,
      token_hash: hashed(secret),
      expires_at: expires,
    });
    return { sessionId, secret, headers: { cookie: `${AUTH_SESSION_COOKIE_NAME}=${secret}` } };
  };

  const owner = await session(1);
  const revoked = await session(1);
  await services.sessions.commandHandler({
    streamId: `auth.session-${revoked.sessionId}`,
    command: { type: "RevokeSession" },
    context: context(id("usr", 1), accounts.owner),
  });
  const superseded = await session(6);
  await createPostgresEventStore({ pool: auth }).appendToStream({
    streamId: `auth.user-session-authority-${id("usr", 6)}`,
    expectedVersion: "no_stream",
    context: context(id("usr", 6), accounts.owner),
    events: [
      {
        eventType: "auth.user-session-authority.generation-advanced",
        payload: { userId: id("usr", 6), sessionGeneration: 1 },
      },
    ],
  });

  let grants = 0;
  const agent = async (scopes: readonly string[]) => {
    const secret = token("ucp_at_");
    await insert(identity, "identity_linked_platform_authorizations", {
      authorization_id: id("upa", ++grants),
      platform_profile_url: "https://agent.example.test/profile",
      client_id: "parity-agent",
      user_id: id("usr", 1),
      account_id: accounts.owner,
      scopes,
      status: "active",
      access_token_hash: hashed(secret),
      access_token_expires_at: inAnHour,
      granted_at: "2026-12-01T00:00:00.000Z",
    });
    return { authorization: `Bearer ${secret}` };
  };
  const guest = token("guest_");
  await insert(auth, "identity_guest_checkout_tokens", {
    token_id: id("gct", 1),
    account_id: id("acc", 90),
    token_hash: hashed(guest),
    expires_at: inAnHour,
  });

  const allowed = (headers: Headers): Caller => ({ headers, standing: "allowed" });
  const forbidden = (headers: Headers): Caller => ({ headers, standing: "forbidden" });
  const nobody = (headers: Headers = {}): Caller => ({ headers, standing: "nobody" });
  const callers: Record<CallerName, Caller> = {
    owner: allowed(owner.headers),
    "owner by bearer": allowed({ authorization: `Bearer ${owner.secret}` }),
    "owner beside cookies nobody can decode": allowed({
      cookie: `theme=%zz; ${owner.headers.cookie}; ${AUTH_SESSION_COOKIE_NAME}=%E0%A4; theme`,
    }),
    viewer: allowed((await session(2)).headers),
    stranger: allowed((await session(3)).headers),
    recovery: allowed((await session(4)).headers),
    agent: allowed(await agent(["account:read"])),
    "agent of the catalog only": forbidden(await agent(["catalog:read"])),
    "checkout guest": forbidden({ cookie: `${AUTH_GUEST_CHECKOUT_COOKIE_NAME}=${guest}` }),
    nobody: nobody(),
    "session behind an empty one": nobody({ cookie: `${owner.headers.cookie}; ${AUTH_SESSION_COOKIE_NAME}` }),
    "unknown session": nobody({ cookie: `${AUTH_SESSION_COOKIE_NAME}=${token("session_")}` }),
    "expired session": nobody((await session(1, "2026-12-01T00:00:00.000Z")).headers),
    "revoked session": nobody(revoked.headers),
    "superseded session": nobody(superseded.headers),
    "suspended account": nobody((await session(5)).headers),
    connector: nobody({ authorization: `Bearer ${token("cc_")}`, cookie: owner.headers.cookie }),
  };
  return { callers, tokens };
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
