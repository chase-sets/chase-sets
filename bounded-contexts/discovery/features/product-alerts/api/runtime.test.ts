import { describe, expect, it, vi } from "vitest";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { AppendToStreamInput, GlobalPosition } from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { productAlertStreamId } from "../domain/domain";
import { createProductAlertRuntime } from "./runtime";

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, GlobalPosition>();

  return {
    loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (projectorName, checkpoint) => {
      checkpoints.set(projectorName, checkpoint);
    },
  };
}

type AnonymousProductAlertIntentRow = {
  intent_id: string;
  anonymous_owner_id: string;
  source_path: string;
  market_side: "listing" | "offer";
  catalog_catalog_item_id: string;
  product_id: string;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  threshold_amount: string | null;
  threshold_currency_code: string | null;
  status: "active" | "claimed" | "expired";
  claimed_account_id: string | null;
  claimed_alert_id: string | null;
  claimed_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
};

const watchOption = (optionId: string, label: string, displayOrder: number) => ({
  optionId,
  code: optionId,
  label,
  displayOrder,
  numericValue: null,
});

/** Every Catalog Item in these tests but cat_plain (no options) is a card sold raw, graded or not. */
const watchProductSchema = {
  canonicalDimensionOrder: [
    { dimensionId: "form", dimensionName: "Form" },
    { dimensionId: "grade", dimensionName: "Grade" },
  ],
  dimensions: [
    {
      dimensionId: "form",
      dimensionName: "Form",
      valueKind: "unordered",
      required: true,
      appliesWhen: [],
      allowedOptions: [watchOption("raw", "Raw", 1)],
    },
    {
      dimensionId: "grade",
      dimensionName: "Grade",
      valueKind: "ordered",
      required: false,
      appliesWhen: [],
      allowedOptions: [watchOption("ungraded", "Ungraded", 1)],
    },
  ],
};

function createAnonymousProductAlertIntentDb() {
  const rows: AnonymousProductAlertIntentRow[] = [];
  const now = () => new Date().toISOString();
  const selectedOptionsMatch = (row: AnonymousProductAlertIntentRow, value: unknown) =>
    JSON.stringify(row.selected_options) === String(value);
  const thresholdAmountMatch = (row: AnonymousProductAlertIntentRow, value: unknown) =>
    row.threshold_amount === (value === null ? null : String(value));
  const thresholdCurrencyMatch = (row: AnonymousProductAlertIntentRow, value: unknown) =>
    row.threshold_currency_code === (value === null ? null : String(value));
  const isActive = (row: AnonymousProductAlertIntentRow) =>
    row.status === "active" && new Date(row.expires_at).getTime() > Date.now();

  const db = {
    query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL lock_timeout)|pg_advisory_xact_lock/.test(sql)) {
        return { rows: [] };
      }

      if (sql.includes("SET status = 'expired'")) {
        const ownerId = String(params[0] ?? "");
        for (const row of rows) {
          if (row.anonymous_owner_id === ownerId && row.status === "active" && !isActive(row)) {
            row.status = "expired";
            row.updated_at = now();
          }
        }
        return { rows: [] };
      }

      if (sql.includes("ORDER BY updated_at DESC")) {
        return {
          rows: rows
            .filter(
              (row) =>
                row.anonymous_owner_id === params[0] &&
                isActive(row) &&
                row.market_side === params[1] &&
                row.catalog_catalog_item_id === params[2] &&
                row.product_id === params[3] &&
                selectedOptionsMatch(row, params[4]) &&
                thresholdAmountMatch(row, params[5]) &&
                thresholdCurrencyMatch(row, params[6]),
            )
            .sort((left, right) => right.updated_at.localeCompare(left.updated_at))
            .slice(0, 1),
        };
      }

      if (sql.includes("SELECT count(*)::text AS count")) {
        return {
          rows: [
            {
              count: String(rows.filter((row) => row.anonymous_owner_id === params[0] && isActive(row)).length),
            },
          ],
        };
      }

      if (sql.includes("INSERT INTO discovery_anonymous_product_alert_intents")) {
        const row: AnonymousProductAlertIntentRow = {
          intent_id: String(params[0]),
          anonymous_owner_id: String(params[1]),
          source_path: String(params[2]),
          market_side: params[3] === "offer" ? "offer" : "listing",
          catalog_catalog_item_id: String(params[4]),
          product_id: String(params[5]),
          selected_options: JSON.parse(String(params[6])) as AnonymousProductAlertIntentRow["selected_options"],
          product_summary: params[7] === null ? null : String(params[7]),
          threshold_amount: params[8] === null ? null : String(params[8]),
          threshold_currency_code: params[9] === null ? null : String(params[9]),
          expires_at: String(params[10]),
          status: "active",
          claimed_account_id: null,
          claimed_alert_id: null,
          claimed_at: null,
          created_at: now(),
          updated_at: now(),
        };
        rows.push(row);
        return { rows: [row] };
      }

      if (sql.includes("SET source_path = $2")) {
        const row = rows.find((candidate) => candidate.intent_id === params[0]);
        if (!row) {
          return { rows: [] };
        }
        row.source_path = String(params[1]);
        row.product_summary = params[2] === null ? null : String(params[2]);
        row.expires_at = String(params[3]);
        row.updated_at = now();
        return { rows: [row] };
      }

      if (sql.includes("SET status = 'claimed'")) {
        const row = rows.find(
          (candidate) => candidate.intent_id === params[0] && candidate.anonymous_owner_id === params[1],
        );
        if (!row || !isActive(row)) {
          return { rows: [] };
        }
        row.status = "claimed";
        row.claimed_account_id = String(params[2]);
        row.claimed_alert_id = String(params[3]);
        row.claimed_at = now();
        row.updated_at = now();
        return { rows: [row] };
      }

      if (sql.includes("WHERE intent_id = $1") && sql.includes("anonymous_owner_id = $2")) {
        return {
          rows: rows.filter((row) => row.intent_id === params[0] && row.anonymous_owner_id === params[1]).slice(0, 1),
        };
      }

      if (sql.includes("FROM discovery_item_detail_pages")) {
        const catalogItemId = String(params[0] ?? "");
        if (catalogItemId === "cat_missing") {
          return { rows: [] };
        }
        return {
          rows: [
            {
              catalog_item_id: catalogItemId,
              status: catalogItemId === "cat_draft" ? "draft" : "active",
              product_schema: catalogItemId === "cat_plain" ? null : watchProductSchema,
            },
          ],
        };
      }

      throw new Error(`Unexpected query in test: ${sql}`);
    }),
  };

  return { db, pool: { ...db, connect: async () => ({ query: db.query, release: () => {} }) }, rows };
}

const context = {
  tenantId: "tnt_discovery" as never,
  audit: {
    performedByUserId: "usr_buyer" as never,
    forAccountId: "acc_buyer" as never,
  },
};

describe("product alert runtime anonymous intents", () => {
  it.each([
    [" 1.5 ", "1.50"],
    ["0.1", "0.10"],
    ["0.00", "0.00"],
    ["9999999999.99", "9999999999.99"],
    ["abc", null],
    ["10000000000.00", null],
  ])("normalizes price amounts through the money primitive: %s", async (thresholdAmount, expected) => {
    const { eventStore } = createInMemoryEventStore();
    const { db, pool } = createAnonymousProductAlertIntentDb();
    const services = createProductAlertRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      pool: pool as never,
    });
    const result = services.createAnonymousProductAlertIntent({
      anonymousOwnerId: "anon_watch_1",
      sourcePath: "/items/charizard",
      marketSide: "listing",
      catalogItemId: "cat_plain",
      productId: "cat_plain::",
      selectedOptions: [],
      thresholdCurrencyCode: "USD",
      thresholdAmount,
    });
    if (expected === null) {
      await expect(result).rejects.toThrow("Price threshold must be a valid decimal.");
    } else {
      await expect(result).resolves.toMatchObject({ threshold_amount: expected });
    }
  });

  it("deduplicates, claims once, and creates no Product Alert event before claim", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const { db, pool, rows } = createAnonymousProductAlertIntentDb();
    const services = createProductAlertRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      pool: pool as never,
    });

    try {
      const first = await services.createAnonymousProductAlertIntent({
        anonymousOwnerId: "anon_watch_1",
        sourcePath: "/items/charizard-base-set?market=watch",
        marketSide: "listing",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form:raw|grade:ungraded",
        selectedOptions: [
          { dimensionId: "grade", optionId: "ungraded" },
          { dimensionId: "form", optionId: "raw" },
        ],
        productSummary: "Raw",
        thresholdAmount: "20",
        thresholdCurrencyCode: "EUR",
      });

      vi.setSystemTime(new Date("2026-06-10T13:00:00.000Z"));
      const second = await services.createAnonymousProductAlertIntent({
        anonymousOwnerId: "anon_watch_1",
        sourcePath: "/items/charizard?market=watch",
        marketSide: "listing",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form:raw|grade:ungraded",
        selectedOptions: [
          { dimensionId: "form", optionId: "raw" },
          { dimensionId: "grade", optionId: "ungraded" },
        ],
        productSummary: "Raw updated",
        thresholdAmount: "20.00",
        thresholdCurrencyCode: "EUR",
      });

      expect(second.intent_id).toBe(first.intent_id);
      expect(second).toMatchObject({
        source_path: "/items/charizard?market=watch",
        selected_options: [
          { dimensionId: "form", optionId: "raw" },
          { dimensionId: "grade", optionId: "ungraded" },
        ],
        product_summary: "Raw / Ungraded",
        threshold_amount: "20.00",
        status: "active",
        expires_at: "2026-07-10T13:00:00.000Z",
      });
      expect(rows).toHaveLength(1);
      expect(await eventStore.readAll()).toEqual([]);

      const claimed = await services.claimAnonymousProductAlertIntent(
        {
          anonymousOwnerId: "anon_watch_1",
          intentId: first.intent_id,
          accountId: "acc_buyer",
        },
        context,
      );

      expect(claimed).toMatchObject({
        intent_id: first.intent_id,
        status: "claimed",
        claimed_account_id: "acc_buyer",
        threshold_amount: "20.00",
      });
      expect(claimed.claimed_alert_id).toMatch(/^pal_/);
      expect(await eventStore.readAll()).toHaveLength(1);
      await expect(
        services.claimAnonymousProductAlertIntent(
          {
            anonymousOwnerId: "anon_watch_1",
            intentId: first.intent_id,
            accountId: "acc_buyer",
          },
          context,
        ),
      ).resolves.toMatchObject({ status: "claimed" });
      expect(await eventStore.readAll()).toHaveLength(1);
      await expect(
        services.claimAnonymousProductAlertIntent(
          {
            anonymousOwnerId: "anon_watch_1",
            intentId: first.intent_id,
            accountId: "acc_other",
          },
          context,
        ),
      ).rejects.toThrow("Watch alert is no longer available.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces the 20 active anonymous Watch intent cap per owner", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const { db, pool } = createAnonymousProductAlertIntentDb();
    const services = createProductAlertRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      pool: pool as never,
    });

    try {
      for (let index = 0; index < 20; index += 1) {
        await services.createAnonymousProductAlertIntent({
          anonymousOwnerId: "anon_watch_1",
          sourcePath: `/items/card-${index}?market=watch`,
          marketSide: "listing",
          catalogItemId: `cat_${index}`,
          productId: `cat_${index}::form:raw|grade:-`,
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Raw",
          thresholdAmount: null,
        });
      }

      await expect(
        services.createAnonymousProductAlertIntent({
          anonymousOwnerId: "anon_watch_1",
          sourcePath: "/items/card-overflow?market=watch",
          marketSide: "listing",
          catalogItemId: "cat_overflow",
          productId: "cat_overflow::form:raw|grade:-",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Raw",
          thresholdAmount: null,
        }),
      ).rejects.toThrow("Too many saved Watch alerts.");
      expect(await eventStore.readAll()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires stale intents and rejects claim after the 30-day TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const { db, pool, rows } = createAnonymousProductAlertIntentDb();
    const services = createProductAlertRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      pool: pool as never,
    });

    try {
      const intent = await services.createAnonymousProductAlertIntent({
        anonymousOwnerId: "anon_watch_1",
        sourcePath: "/items/charizard-base-set?market=watch",
        marketSide: "offer",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form:raw|grade:-",
        selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
        productSummary: "Raw",
        thresholdAmount: "350.00",
        thresholdCurrencyCode: "USD",
      });

      vi.setSystemTime(new Date("2026-07-10T12:00:00.001Z"));
      await expect(
        services.claimAnonymousProductAlertIntent(
          {
            anonymousOwnerId: "anon_watch_1",
            intentId: intent.intent_id,
            accountId: "acc_buyer",
          },
          context,
        ),
      ).rejects.toThrow("Watch alert is no longer available.");
      expect(rows[0]?.status).toBe("expired");
      expect(await eventStore.readAll()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("product alert runtime catalog check", () => {
  const account = {
    accountId: "acc_buyer",
    marketSide: "listing" as const,
    catalogItemId: "cat_charizard",
    productId: "cat_charizard::form:raw|grade:ungraded",
    selectedOptions: [
      { dimensionId: "grade", optionId: "ungraded" },
      { dimensionId: "form", optionId: "raw" },
    ],
    productSummary: "PROBE spoofed summary",
    thresholdAmount: "1.00",
    thresholdCurrencyCode: "USD",
  };
  const guest = { ...account, anonymousOwnerId: "anon_watch_1", sourcePath: "/items/charizard?market=watch" };

  function setUp() {
    const { eventStore } = createInMemoryEventStore();
    const { db, pool, rows } = createAnonymousProductAlertIntentDb();
    const services = createProductAlertRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      pool: pool as never,
    });
    return { services, rows, eventStore };
  }

  it("takes an account alert's summary from the catalog, not the request", async () => {
    const { services, eventStore } = setUp();

    await services.createProductAlert(account, context);

    const [event] = await eventStore.readAll();
    expect(event?.payload).toMatchObject({
      catalogItemId: "cat_charizard",
      productId: "cat_charizard::form:raw|grade:ungraded",
      selectedOptions: [
        { dimensionId: "form", optionId: "raw" },
        { dimensionId: "grade", optionId: "ungraded" },
      ],
      productSummary: "Raw / Ungraded",
    });
  });

  it("gives an alert on an item without options no summary", async () => {
    const { services, eventStore } = setUp();

    await services.createProductAlert(
      { ...account, catalogItemId: "cat_plain", productId: "cat_plain::", selectedOptions: [] },
      context,
    );

    const [event] = await eventStore.readAll();
    expect(event?.payload).toMatchObject({ productId: "cat_plain::", selectedOptions: [], productSummary: null });
  });

  it.each([
    ["an item the catalog does not have", { catalogItemId: "cat_missing", productId: "cat_missing::form:raw|grade:-" }],
    ["an item that is not active", { catalogItemId: "cat_draft", productId: "cat_draft::form:raw|grade:-" }],
  ])("refuses an account alert or a guest's on %s and records nothing", async (_, item) => {
    const { services, rows, eventStore } = setUp();
    const named = { ...item, selectedOptions: [{ dimensionId: "form", optionId: "raw" }] };

    await expect(services.createProductAlert({ ...account, ...named }, context)).rejects.toThrow(
      "Product Alert requires an active Catalog Item.",
    );
    await expect(services.createAnonymousProductAlertIntent({ ...guest, ...named })).rejects.toThrow(
      "Product Alert requires an active Catalog Item.",
    );
    expect(await eventStore.readAll()).toEqual([]);
    expect(rows).toEqual([]);
  });

  it.each([
    ["a product id that is not the selected options' product", { productId: "prd_made_up" }],
    [
      "an option the item does not offer",
      {
        productId: "cat_charizard::form:raw|grade:-",
        selectedOptions: [
          { dimensionId: "form", optionId: "raw" },
          { dimensionId: "edition", optionId: "first" },
        ],
      },
    ],
  ])("refuses an account alert or a guest's naming %s and records nothing", async (_, product) => {
    const { services, rows, eventStore } = setUp();
    const message = "Product Alert product is not one of the Catalog Item's products for the selected options.";

    await expect(services.createProductAlert({ ...account, ...product }, context)).rejects.toThrow(message);
    await expect(services.createAnonymousProductAlertIntent({ ...guest, ...product })).rejects.toThrow(message);
    expect(await eventStore.readAll()).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("refuses a selection that leaves out a required option", async () => {
    const { services, eventStore } = setUp();

    await expect(
      services.createProductAlert(
        {
          ...account,
          productId: "cat_charizard::form:-|grade:ungraded",
          selectedOptions: [{ dimensionId: "grade", optionId: "ungraded" }],
        },
        context,
      ),
    ).rejects.toThrow("Selection must include Form.");
    expect(await eventStore.readAll()).toEqual([]);
  });

  it("saves a guest's alert with the catalog's summary and claims it with the catalog's", async () => {
    const { services, eventStore } = setUp();

    const intent = await services.createAnonymousProductAlertIntent(guest);
    expect(intent).toMatchObject({
      product_id: "cat_charizard::form:raw|grade:ungraded",
      product_summary: "Raw / Ungraded",
    });

    await services.claimAnonymousProductAlertIntent(
      { anonymousOwnerId: guest.anonymousOwnerId, intentId: intent.intent_id, accountId: "acc_buyer" },
      context,
    );
    const [event] = await eventStore.readAll();
    expect(event?.payload).toMatchObject({ productSummary: "Raw / Ungraded" });
  });

  it("refuses to claim a guest's alert saved on an item that is no longer active, and keeps it", async () => {
    const { services, rows, eventStore } = setUp();
    const intent = await services.createAnonymousProductAlertIntent(guest);
    rows[0]!.catalog_catalog_item_id = "cat_draft";
    rows[0]!.product_id = "cat_draft::form:raw|grade:ungraded";

    await expect(
      services.claimAnonymousProductAlertIntent(
        { anonymousOwnerId: guest.anonymousOwnerId, intentId: intent.intent_id, accountId: "acc_buyer" },
        context,
      ),
    ).rejects.toThrow("Product Alert requires an active Catalog Item.");
    expect(rows[0]).toMatchObject({ status: "active", claimed_alert_id: null });
    expect(await eventStore.readAll()).toEqual([]);
  });

  it("refuses to claim an alert whose saved price has no currency, and keeps it", async () => {
    const { services, rows, eventStore } = setUp();
    const intent = await services.createAnonymousProductAlertIntent(guest);
    rows[0]!.threshold_currency_code = null;

    await expect(
      services.claimAnonymousProductAlertIntent(
        { anonymousOwnerId: guest.anonymousOwnerId, intentId: intent.intent_id, accountId: "acc_buyer" },
        context,
      ),
    ).rejects.toThrow("Product Alert threshold must include both amount and currency.");
    expect(rows[0]).toMatchObject({ status: "active", claimed_alert_id: null });
    expect(await eventStore.readAll()).toEqual([]);
  });

  it("refuses text the database cannot store with the words for a missing value", async () => {
    const { services } = setUp();
    const refused = async (answer: Promise<unknown>, words: string) =>
      expect(answer).rejects.toMatchObject({
        name: "DiscoveryDomainError",
        message: expect.stringContaining(words),
      });

    await refused(
      services.createProductAlert({ ...account, catalogItemId: "cat_\0" }, context),
      "requires a Catalog Item.",
    );
    await refused(
      services.createAnonymousProductAlertIntent({ ...guest, sourcePath: "/\0" }),
      "source path is required.",
    );
    await refused(
      services.claimAnonymousProductAlertIntent(
        { anonymousOwnerId: guest.anonymousOwnerId, intentId: "pai_\0", accountId: "acc_buyer" },
        context,
      ),
      "Watch alert was not found.",
    );
    await refused(
      services.pauseProductAlert({ accountId: "acc_buyer", alertId: "pal_\0" }, context),
      "Product Alert was not found.",
    );
  });
});

describe("a guest's alert claimed by an account", () => {
  const guest = {
    anonymousOwnerId: "anon_watch_1",
    sourcePath: "/items/charizard?market=watch",
    marketSide: "listing" as const,
    catalogItemId: "cat_charizard",
    productId: "cat_charizard::form:raw|grade:ungraded",
    selectedOptions: [
      { dimensionId: "form", optionId: "raw" },
      { dimensionId: "grade", optionId: "ungraded" },
    ],
    thresholdAmount: "20.00",
    thresholdCurrencyCode: "USD",
  };

  /** `appends` says, append by append, whether the alert is stored and whether its answer arrives. */
  async function setUp(appends: ("refused" | "answer lost")[] = []) {
    const { eventStore: stored } = createInMemoryEventStore();
    const eventStore: EventStore = {
      ...stored,
      appendToStream: async (input: AppendToStreamInput) => {
        const outcome = appends.shift();
        if (outcome === "refused") throw new Error("Event store unavailable.");
        const result = await stored.appendToStream(input);
        if (outcome === "answer lost") throw new Error("Connection terminated unexpectedly");
        return result;
      },
    };
    const { db, pool, rows } = createAnonymousProductAlertIntentDb();
    const services = createProductAlertRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      pool: pool as never,
    });
    const { intent_id: intentId } = await services.createAnonymousProductAlertIntent(guest);
    const claim = (accountId = "acc_buyer") =>
      services.claimAnonymousProductAlertIntent(
        { anonymousOwnerId: guest.anonymousOwnerId, intentId, accountId },
        context,
      );
    const created = async () =>
      (await stored.readAll()).filter((event) => event.eventType === "discovery.product-alert.created");
    return { services, rows, claim, created };
  }

  it("creates the alert under the stored id when a retry follows a claim whose alert was not stored", async () => {
    const { rows, claim, created } = await setUp(["refused"]);

    await expect(claim()).rejects.toThrow("Event store unavailable.");
    const alertId = rows[0]!.claimed_alert_id;
    expect(rows[0]).toMatchObject({ status: "claimed", claimed_account_id: "acc_buyer" });
    expect(alertId).toMatch(/^pal_/);
    expect(await created()).toHaveLength(0);

    await expect(claim()).resolves.toMatchObject({ status: "claimed", claimed_alert_id: alertId });
    await expect(claim()).resolves.toMatchObject({ status: "claimed", claimed_alert_id: alertId });
    expect((await created()).map((event) => event.payload)).toEqual([
      expect.objectContaining({
        alertId,
        accountId: "acc_buyer",
        thresholdAmount: "20.00",
        thresholdCurrencyCode: "USD",
      }),
    ]);
  });

  it("creates the alert for an intent that was already claimed without one", async () => {
    const { rows, claim, created } = await setUp();
    Object.assign(rows[0]!, { status: "claimed", claimed_account_id: "acc_buyer", claimed_alert_id: "pal_stored" });

    await expect(claim()).resolves.toMatchObject({ claimed_alert_id: "pal_stored" });
    expect((await created()).map((event) => event.payload)).toEqual([
      expect.objectContaining({ alertId: "pal_stored" }),
    ]);
  });

  it("answers the alert that was stored when the answer to its append is lost", async () => {
    const { rows, claim, created } = await setUp(["answer lost"]);

    const claimed = await runWithEventCommitMetadata(async () => ({
      answer: await claim(),
      receipt: getEventCommitMetadata(),
    }));

    const [event] = await created();
    expect(claimed.answer).toMatchObject({ status: "claimed", claimed_alert_id: rows[0]!.claimed_alert_id });
    expect(claimed.receipt.eventIds).toEqual([String(event!.eventId)]);
    await expect(claim()).resolves.toMatchObject({ claimed_alert_id: claimed.answer.claimed_alert_id });
    expect(await created()).toHaveLength(1);
  });

  it("answers concurrent claims by one account with the same alert", async () => {
    const { claim, created } = await setUp();

    const answers = await Promise.all([claim(), claim(), claim()]);

    expect(new Set(answers.map((answer) => answer.claimed_alert_id)).size).toBe(1);
    expect(await created()).toHaveLength(1);
  });

  it("keeps an unfinished claim for the account that made it", async () => {
    const { claim, created } = await setUp(["refused"]);
    await expect(claim()).rejects.toThrow("Event store unavailable.");

    await expect(claim("acc_other")).rejects.toThrow("Watch alert is no longer available.");
    expect(await created()).toHaveLength(0);
  });

  it("answers a claimed alert that was deleted since and does not make it again", async () => {
    const { services, rows, claim, created } = await setUp();
    await claim();
    await services.commandHandler({
      streamId: productAlertStreamId(rows[0]!.claimed_alert_id!),
      context,
      command: { type: "DeleteProductAlert" },
    });

    await expect(claim()).resolves.toMatchObject({ status: "claimed" });
    expect(await created()).toHaveLength(1);
  });
});
