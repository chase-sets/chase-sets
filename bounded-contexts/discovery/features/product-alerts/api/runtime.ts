import { isGuestOwnerId } from "@chase-sets/auth-context";
import { createHash } from "node:crypto";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { createId } from "@chase-sets/primitives/typed-ids";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { DiscoveryRuntimeDeps } from "../../../support/runtime-support";
import { assertDiscovery, DiscoveryDomainError } from "../../../support/runtime-support/domain-error";
import {
  decideProductAlert,
  evolveProductAlert,
  initialProductAlertState,
  productAlertStreamId,
  type CreateProductAlertCommand,
  type ProductAlertCommand,
  type ProductAlertEvent,
  type ProductAlertMarketSide,
  type ProductAlertSelectedOption,
  type ProductAlertState,
  type ProductAlertStatus,
} from "../domain/domain";
import { getProductAlert, listProductAlerts, type ProductAlertPageRow } from "../read-model/queries";
import { getDiscoveryItemProductCatalog } from "../../item-detail/read-model/queries";
import { createDiscoveryProductDescriptor, summarizeSelections } from "../../item-detail/domain/product-resolution";
import { buildProductAlertPageProjectionHandlers } from "../read-model/projection";
import {
  PRODUCT_ALERT_ATTEMPT_ID_PATTERN,
  type AnonymousProductAlertIntent,
  type CreateAnonymousProductAlertIntentRequest,
  type CreateProductAlertRequest,
} from "./contracts";

const ANONYMOUS_PRODUCT_ALERT_TTL_MS = 1000 * 60 * 60 * 24 * 30;
const MAX_ACTIVE_ANONYMOUS_PRODUCT_ALERT_INTENTS = 20;
const INTENT_UNAVAILABLE = "Watch alert is no longer available. Start a new alert from the item page.";

type AnonymousProductAlertIntentRow = Omit<
  AnonymousProductAlertIntent,
  "catalog_item_id" | "selected_options" | "threshold_amount"
> &
  Readonly<{
    catalog_catalog_item_id: string;
    selected_options: unknown;
    threshold_amount: string | number | null;
  }>;

function normalizeRequiredText(value: string, message: string) {
  const normalized = value.trim();
  // PostgreSQL has no text with a NUL in it.
  assertDiscovery(normalized.length > 0 && !normalized.includes("\0"), message);
  return normalized;
}

function normalizeOptionalText(value: string | null | undefined) {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

function normalizeAnonymousOwnerId(value: string) {
  const normalized = normalizeRequiredText(value, "Anonymous Product Alert owner is required.");
  assertDiscovery(isGuestOwnerId(normalized), "Anonymous Product Alert owner is invalid.");
  return normalized;
}

function normalizeSourcePath(value: string) {
  const normalized = normalizeRequiredText(value, "Product Alert source path is required.");
  assertDiscovery(normalized.startsWith("/") && !normalized.startsWith("//"), "Product Alert source path is invalid.");
  return normalized;
}

function normalizeMarketSide(value: ProductAlertMarketSide) {
  assertDiscovery(value === "listing" || value === "offer", "Product Alert market side is invalid.");
  return value;
}

function normalizeOptionalMoney(value: string | null | undefined) {
  const normalized = normalizeOptionalText(value);
  if (normalized === null) {
    return null;
  }

  assertDiscovery(/^\d+(\.\d{1,2})?$/.test(normalized), "Price threshold must be a valid decimal.");
  const cents = tryMoneyToCents(normalized);
  assertDiscovery(cents !== null, "Price threshold must be a valid decimal.");
  return centsToMoneyAmount(cents);
}

function normalizeOptionalCurrencyCode(value: string | null | undefined) {
  const normalized = normalizeOptionalText(value)?.toUpperCase() ?? null;
  assertDiscovery(normalized === null || /^[A-Z]{3}$/.test(normalized), "Price threshold currency is invalid.");
  return normalized;
}

function normalizeSelectedOptions(selectedOptions: readonly ProductAlertSelectedOption[]) {
  return [...selectedOptions]
    .map((selection) => ({
      dimensionId: String(selection.dimensionId ?? "").trim(),
      optionId: String(selection.optionId ?? "").trim(),
    }))
    .filter((selection) => selection.dimensionId.length > 0 && selection.optionId.length > 0)
    .sort((left, right) =>
      left.dimensionId === right.dimensionId
        ? left.optionId.localeCompare(right.optionId)
        : left.dimensionId.localeCompare(right.dimensionId),
    );
}

const ulidAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * The alert one create attempt owns: the account, the attempt and the request as the alert
 * would record it. A resend of the same request is the same alert; the same attempt sent with
 * a different request (the form changed and was sent again) is a different alert.
 */
function attemptProductAlertId(
  input: CreateProductAlertRequest & Readonly<{ accountId: string; attemptId: string }>,
): string {
  const request = [
    "product-alert.create",
    input.accountId,
    input.attemptId,
    normalizeMarketSide(input.marketSide),
    input.catalogItemId.trim(),
    input.productId.trim(),
    normalizeSelectedOptions(input.selectedOptions ?? []),
    normalizeOptionalMoney(input.thresholdAmount),
    normalizeOptionalCurrencyCode(input.thresholdCurrencyCode),
  ];
  const digest = createHash("sha256").update(JSON.stringify(request)).digest();
  const body = Array.from(digest.subarray(0, 26), (byte, index) => ulidAlphabet[index === 0 ? byte & 7 : byte & 31]);
  return `pal_${body.join("")}`;
}

function normalizeAnonymousProductAlertIntentRow(row: AnonymousProductAlertIntentRow): AnonymousProductAlertIntent {
  return {
    intent_id: row.intent_id,
    anonymous_owner_id: row.anonymous_owner_id,
    source_path: row.source_path,
    market_side: row.market_side,
    catalog_item_id: row.catalog_catalog_item_id,
    product_id: row.product_id,
    selected_options: Array.isArray(row.selected_options)
      ? normalizeSelectedOptions(row.selected_options as ProductAlertSelectedOption[])
      : [],
    product_summary: row.product_summary,
    threshold_amount: row.threshold_amount === null ? null : Number(row.threshold_amount).toFixed(2),
    threshold_currency_code: row.threshold_currency_code,
    status: row.status,
    claimed_account_id: row.claimed_account_id,
    claimed_alert_id: row.claimed_alert_id,
    claimed_at: row.claimed_at,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export type ProductAlertServices = Readonly<{
  commandHandler: CommandHandler<ProductAlertCommand, ProductAlertState, ProductAlertEvent>;
  createProductAlert: (
    input: CreateProductAlertRequest & Readonly<{ accountId: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ alertId: string; version: number; status: ProductAlertStatus }>>;
  pauseProductAlert: (
    input: Readonly<{ accountId: string; alertId: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ alertId: string; version: number }>>;
  resumeProductAlert: (
    input: Readonly<{ accountId: string; alertId: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ alertId: string; version: number }>>;
  deleteProductAlert: (
    input: Readonly<{ accountId: string; alertId: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ alertId: string; version: number }>>;
  listProductAlerts: (input: Readonly<{ accountId: string }>) => Promise<readonly ProductAlertPageRow[]>;
  getProductAlert: (input: Readonly<{ accountId: string; alertId: string }>) => Promise<ProductAlertPageRow | null>;
  createAnonymousProductAlertIntent: (
    input: CreateAnonymousProductAlertIntentRequest & Readonly<{ anonymousOwnerId: string }>,
  ) => Promise<AnonymousProductAlertIntent>;
  getAnonymousProductAlertIntent: (
    input: Readonly<{ anonymousOwnerId: string; intentId: string }>,
  ) => Promise<AnonymousProductAlertIntent | null>;
  claimAnonymousProductAlertIntent: (
    input: Readonly<{ anonymousOwnerId: string; intentId: string; accountId: string }>,
    context: EventStoreContext,
  ) => Promise<AnonymousProductAlertIntent>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createProductAlertRuntime(deps: DiscoveryRuntimeDeps): ProductAlertServices {
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<ProductAlertEvent>(),
    initialState: () => initialProductAlertState,
    evolve: evolveProductAlert,
    decide: decideProductAlert,
  });

  async function ensureOwnedAlert(accountId: string, alertId: string) {
    const alert = alertId.includes("\0") ? null : await getProductAlert(deps.db, { accountId, alertId });
    if (!alert || alert.status === "deleted") {
      throw new DiscoveryDomainError("Product Alert was not found.");
    }
    return alert;
  }

  async function expireAnonymousProductAlertIntents(anonymousOwnerId: string, db: PgQueryable = deps.db) {
    await db.query(
      `UPDATE discovery_anonymous_product_alert_intents
       SET status = 'expired', updated_at = now()
       WHERE anonymous_owner_id = $1
         AND status = 'active'
         AND expires_at <= now()`,
      [anonymousOwnerId],
    );
  }

  async function getAnonymousProductAlertIntent(
    input: Readonly<{ anonymousOwnerId: string; intentId: string }>,
  ): Promise<AnonymousProductAlertIntent | null> {
    const anonymousOwnerId = normalizeAnonymousOwnerId(input.anonymousOwnerId);
    if (input.intentId.includes("\0")) return null;
    await expireAnonymousProductAlertIntents(anonymousOwnerId);

    const result = await deps.db.query<AnonymousProductAlertIntentRow>(
      `SELECT *
       FROM discovery_anonymous_product_alert_intents
       WHERE intent_id = $1
         AND anonymous_owner_id = $2`,
      [input.intentId, anonymousOwnerId],
    );

    return result.rows[0] ? normalizeAnonymousProductAlertIntentRow(result.rows[0]) : null;
  }

  /**
   * The product an alert names, checked against the catalog: the item must be active, and the
   * product one of its products for the selected options. The summary is the catalog's option
   * labels for that product, as the item page shows them, never the request's.
   */
  async function resolveCatalogProduct(
    input: Readonly<{
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly ProductAlertSelectedOption[];
    }>,
  ) {
    const catalogItemId = normalizeRequiredText(input.catalogItemId, "Product Alert requires a Catalog Item.");
    const productId = normalizeRequiredText(input.productId, "Product Alert requires a Product.");
    const requested = normalizeSelectedOptions(input.selectedOptions);
    const catalogItem = await getDiscoveryItemProductCatalog(deps.db, catalogItemId);
    assertDiscovery(catalogItem?.status === "active", "Product Alert requires an active Catalog Item.");
    const product = createDiscoveryProductDescriptor({
      catalogItemId,
      productSchema: catalogItem.productSchema,
      selection: requested,
    });
    assertDiscovery(
      product.productId === productId && product.selection.length === requested.length,
      "Product Alert product is not one of the Catalog Item's products for the selected options.",
    );
    const labels = catalogItem.productSchema
      ? summarizeSelections(
          catalogItem.productSchema,
          Object.fromEntries(product.selection.map((selection) => [selection.dimensionId, selection.optionId])),
        ).map((selection) => selection.optionLabel)
      : [];

    return {
      catalogItemId,
      productId,
      selectedOptions: normalizeSelectedOptions(product.selection),
      productSummary: labels.length > 0 ? labels.join(" / ") : null,
    };
  }

  async function createAccountProductAlert(
    input: CreateProductAlertRequest & Readonly<{ accountId: string }>,
    context: EventStoreContext,
  ) {
    const attemptId = normalizeOptionalText(input.attemptId);
    if (attemptId === null) {
      return createAccountProductAlertWithId({ ...input, alertId: createId("pal") }, context);
    }

    assertDiscovery(PRODUCT_ALERT_ATTEMPT_ID_PATTERN.test(attemptId), "Product Alert attempt id is invalid.");
    const alertId = attemptProductAlertId({ ...input, attemptId });
    try {
      return await createAccountProductAlertWithId({ ...input, alertId }, context);
    } catch (error) {
      // The attempt was applied before (or concurrently): answer that alert and its events as
      // this write's receipt, so the page after it reads the alert the first send created.
      const stored = await findStoredProductAlert(input.accountId, alertId);
      if (!stored) throw error;
      return stored;
    }
  }

  /** The account's alert as its own events have it, with those events as this write's receipt. */
  async function findStoredProductAlert(accountId: string, alertId: string) {
    const loaded = await repository.load(productAlertStreamId(alertId));
    if (loaded.state.alertId !== alertId || loaded.state.accountId !== accountId || !loaded.state.status) {
      return null;
    }
    recordCommittedEvents(loaded.storedEvents);
    return { alertId, version: loaded.version, status: loaded.state.status };
  }

  async function createAccountProductAlertWithId(
    input: CreateProductAlertRequest & Readonly<{ accountId: string; alertId: string }>,
    context: EventStoreContext,
  ) {
    return appendProductAlert(await createProductAlertCommand(input), context);
  }

  async function createProductAlertCommand(
    input: CreateProductAlertRequest & Readonly<{ accountId: string; alertId: string }>,
  ): Promise<CreateProductAlertCommand> {
    const product = await resolveCatalogProduct({
      catalogItemId: input.catalogItemId,
      productId: input.productId,
      selectedOptions: input.selectedOptions ?? [],
    });
    return {
      type: "CreateProductAlert",
      alertId: input.alertId,
      accountId: input.accountId,
      marketSide: input.marketSide,
      catalogItemId: product.catalogItemId,
      productId: product.productId,
      selectedOptions: product.selectedOptions,
      productSummary: product.productSummary,
      thresholdAmount: input.thresholdAmount ?? null,
      thresholdCurrencyCode: input.thresholdCurrencyCode ?? null,
    };
  }

  async function appendProductAlert(command: CreateProductAlertCommand, context: EventStoreContext) {
    const result = await commandHandler({
      streamId: productAlertStreamId(command.alertId),
      expectedVersion: "no_stream",
      context,
      command,
    });

    return { alertId: command.alertId, version: result.version, status: "active" as const };
  }

  const claimCommand = (intent: AnonymousProductAlertIntent, accountId: string, alertId: string) =>
    createProductAlertCommand({
      alertId,
      accountId,
      marketSide: intent.market_side,
      catalogItemId: intent.catalog_item_id,
      productId: intent.product_id,
      selectedOptions: intent.selected_options,
      thresholdAmount: intent.threshold_amount,
      thresholdCurrencyCode: intent.threshold_currency_code,
    });

  /**
   * Creates the alert a claimed intent names. An append that fails may still be stored, now or by
   * another request for the same claim, so the intent keeps the id: the next try creates the alert
   * under it, or finds it there.
   */
  async function createClaimedProductAlert(command: CreateProductAlertCommand, context: EventStoreContext) {
    try {
      await appendProductAlert(command, context);
    } catch (error) {
      if (!(await findStoredProductAlert(command.accountId, command.alertId))) throw error;
    }
  }

  /**
   * Runs `work` alone among one guest's saves, so the limit and the duplicate check hold when
   * several arrive at once. The lock ends with the transaction, and waiting for it is bounded.
   */
  function saveForGuest<T>(anonymousOwnerId: string, work: (db: PgQueryable) => Promise<T>) {
    if (!deps.pool) throw new Error("Saving a guest's Product Alert needs the database pool.");
    return withPgTransaction(deps.pool, async (db) => {
      await db.query("SET LOCAL lock_timeout = '2s'");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `discovery.guest-product-alerts:${anonymousOwnerId}`,
      ]);
      return work(db);
    });
  }

  return {
    commandHandler,
    createProductAlert: createAccountProductAlert,
    async pauseProductAlert(input, context) {
      await ensureOwnedAlert(input.accountId, input.alertId);
      const result = await commandHandler({
        streamId: productAlertStreamId(input.alertId),
        context,
        command: { type: "PauseProductAlert" },
      });

      return { alertId: input.alertId, version: result.version };
    },
    async resumeProductAlert(input, context) {
      await ensureOwnedAlert(input.accountId, input.alertId);
      const result = await commandHandler({
        streamId: productAlertStreamId(input.alertId),
        context,
        command: { type: "ResumeProductAlert" },
      });

      return { alertId: input.alertId, version: result.version };
    },
    async deleteProductAlert(input, context) {
      await ensureOwnedAlert(input.accountId, input.alertId);
      const result = await commandHandler({
        streamId: productAlertStreamId(input.alertId),
        context,
        command: { type: "DeleteProductAlert" },
      });

      return { alertId: input.alertId, version: result.version };
    },
    listProductAlerts: (input) => listProductAlerts(deps.db, input),
    getProductAlert: (input) => getProductAlert(deps.db, input),
    async createAnonymousProductAlertIntent(input) {
      const anonymousOwnerId = normalizeAnonymousOwnerId(input.anonymousOwnerId);
      const sourcePath = normalizeSourcePath(input.sourcePath);
      const marketSide = normalizeMarketSide(input.marketSide);
      const thresholdAmount = normalizeOptionalMoney(input.thresholdAmount);
      const thresholdCurrencyCode = normalizeOptionalCurrencyCode(input.thresholdCurrencyCode);
      assertDiscovery(
        (thresholdAmount === null) === (thresholdCurrencyCode === null),
        "Price threshold must include both amount and currency.",
      );
      const { catalogItemId, productId, selectedOptions, productSummary } = await resolveCatalogProduct({
        catalogItemId: input.catalogItemId,
        productId: input.productId,
        selectedOptions: input.selectedOptions ?? [],
      });

      return saveForGuest(anonymousOwnerId, async (db) => {
        await expireAnonymousProductAlertIntents(anonymousOwnerId, db);

        const existingResult = await db.query<AnonymousProductAlertIntentRow>(
          `SELECT *
           FROM discovery_anonymous_product_alert_intents
           WHERE anonymous_owner_id = $1
             AND status = 'active'
             AND expires_at > now()
             AND market_side = $2
             AND catalog_catalog_item_id = $3
             AND product_id = $4
             AND selected_options = $5::jsonb
             AND threshold_amount IS NOT DISTINCT FROM $6::numeric
             AND threshold_currency_code IS NOT DISTINCT FROM $7
           ORDER BY updated_at DESC
           LIMIT 1
           FOR UPDATE`,
          [
            anonymousOwnerId,
            marketSide,
            catalogItemId,
            productId,
            JSON.stringify(selectedOptions),
            thresholdAmount,
            thresholdCurrencyCode,
          ],
        );

        const expiresAt = new Date(Date.now() + ANONYMOUS_PRODUCT_ALERT_TTL_MS).toISOString();

        if (existingResult.rows[0]) {
          const result = await db.query<AnonymousProductAlertIntentRow>(
            `UPDATE discovery_anonymous_product_alert_intents
             SET source_path = $2,
                 product_summary = $3,
                 expires_at = $4,
                 updated_at = now()
             WHERE intent_id = $1
             RETURNING *`,
            [existingResult.rows[0].intent_id, sourcePath, productSummary, expiresAt],
          );

          return normalizeAnonymousProductAlertIntentRow(result.rows[0]);
        }

        const countResult = await db.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM discovery_anonymous_product_alert_intents
           WHERE anonymous_owner_id = $1
             AND status = 'active'
             AND expires_at > now()`,
          [anonymousOwnerId],
        );
        assertDiscovery(
          Number(countResult.rows[0]?.count ?? 0) < MAX_ACTIVE_ANONYMOUS_PRODUCT_ALERT_INTENTS,
          "Too many saved Watch alerts. Finish registration or wait before saving another alert.",
        );

        const result = await db.query<AnonymousProductAlertIntentRow>(
          `INSERT INTO discovery_anonymous_product_alert_intents (
             intent_id,
             anonymous_owner_id,
             source_path,
             market_side,
             catalog_catalog_item_id,
             product_id,
             selected_options,
             product_summary,
             threshold_amount,
             threshold_currency_code,
             expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::numeric, $10, $11)
           RETURNING *`,
          [
            createId("pai"),
            anonymousOwnerId,
            sourcePath,
            marketSide,
            catalogItemId,
            productId,
            JSON.stringify(selectedOptions),
            productSummary,
            thresholdAmount,
            thresholdCurrencyCode,
            expiresAt,
          ],
        );

        return normalizeAnonymousProductAlertIntentRow(result.rows[0]);
      });
    },
    getAnonymousProductAlertIntent,
    async claimAnonymousProductAlertIntent(input, context) {
      const anonymousOwnerId = normalizeAnonymousOwnerId(input.anonymousOwnerId);
      const accountId = normalizeRequiredText(input.accountId, "Product Alert account is required.");

      const owned = { anonymousOwnerId, intentId: input.intentId };
      let intent = await getAnonymousProductAlertIntent(owned);
      assertDiscovery(intent, "Watch alert was not found. Start a new alert from the item page.");

      if (intent.status === "active") {
        const alertId = createId("pal");
        const command = await claimCommand(intent, accountId, alertId);
        // An alert that would be refused is refused here, while the guest still has the intent.
        decideProductAlert(initialProductAlertState, command);

        const result = await deps.db.query<AnonymousProductAlertIntentRow>(
          `UPDATE discovery_anonymous_product_alert_intents
           SET status = 'claimed',
               claimed_account_id = $3,
               claimed_alert_id = $4,
               claimed_at = now(),
               updated_at = now()
           WHERE intent_id = $1
             AND anonymous_owner_id = $2
             AND status = 'active'
             AND expires_at > now()
           RETURNING *`,
          [input.intentId, anonymousOwnerId, accountId, alertId],
        );
        if (result.rows[0]) {
          await createClaimedProductAlert(command, context);
          return normalizeAnonymousProductAlertIntentRow(result.rows[0]);
        }
        // It expired, or another request claimed it first.
        intent = await getAnonymousProductAlertIntent(owned);
      }

      const alertId =
        intent?.status === "claimed" && intent.claimed_account_id === accountId && intent.claimed_alert_id;
      assertDiscovery(intent && alertId, INTENT_UNAVAILABLE);

      if (!(await findStoredProductAlert(accountId, alertId))) {
        await createClaimedProductAlert(await claimCommand(intent, accountId, alertId), context);
      }
      return intent;
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "discovery-product-alert-page-projection",
        handlers: buildProductAlertPageProjectionHandlers(deps.db),
      }),
    ],
  };
}
