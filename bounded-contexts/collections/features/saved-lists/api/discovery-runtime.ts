import { isGuestOwnerId } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createId, type AccountId } from "@chase-sets/primitives/typed-ids";
import { SavedListConcurrencyConflictError, type SavedListServices } from "./runtime";
import {
  savedListLimits,
  type SavedListCommandId,
  type SavedListCommandReceipt,
  type SavedListCommandResult,
  type SavedListId,
  type SavedListLineId,
  type SavedListProductCatalog,
  type SavedListProductSelection,
} from "../domain/contracts";
import { listRecentSavedLists } from "../read-model/picker-queries";
import { isSavedListLineInAnotherList } from "../read-model/queries";
import {
  savedListCanonicalIdentifier,
  savedListCanonicalProduct,
  savedListCanonicalTitle,
  savedListFingerprint,
} from "./anonymous-owner";
import type {
  AddProductToSavedListRequest,
  AnonymousSavedListClaimPreparation,
  AnonymousSavedListIntent,
  CreateAnonymousSavedListIntentRequest,
  SavedListAdditionResponse,
  SavedListAdditionTokens,
  SavedListDestination,
  SavedListDiscoverySurface,
} from "./discovery-contracts";
import { readAnonymousOwnerActivation } from "../read-model/anonymous-owner-activation";

const ANONYMOUS_SAVED_LIST_TTL_MS = 1000 * 60 * 60 * 24 * 30;
const MAX_ACTIVE_ANONYMOUS_SAVED_LIST_INTENTS = 20;
const anonymousIntentColumns = `intent_id, anonymous_owner_fingerprint, owner_revision,
  source_path, source_surface, catalog_catalog_item_id, product_id, selected_options,
  product_summary, add_command_id, line_id, status, claimed_account_id, claimed_list_id,
  claimed_create_command_id, claimed_list_title, claimed_tracked_quantity,
  claimed_expected_version, claimed_response, claimed_at, expires_at, created_at, updated_at`;

export type SavedListDiscoveryErrorCode =
  | "invalid-request"
  | "invalid-product"
  | "product-retired"
  | "product-not-found"
  | "catalog-unavailable"
  | "list-not-found"
  | "list-unavailable"
  | "intent-not-found"
  | "intent-expired"
  | "intent-already-claimed"
  | "intent-limit-reached";

export class SavedListDiscoveryError extends Error {
  constructor(
    readonly code: SavedListDiscoveryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SavedListDiscoveryError";
  }
}

type AnonymousIntentRow = Readonly<{
  intent_id: string;
  anonymous_owner_fingerprint: string;
  owner_revision: number;
  source_path: string;
  source_surface: SavedListDiscoverySurface;
  catalog_catalog_item_id: string;
  product_id: string;
  selected_options: unknown;
  product_summary: string | null;
  add_command_id: string;
  line_id: string;
  status: AnonymousSavedListIntent["status"];
  claimed_account_id: string | null;
  claimed_list_id: string | null;
  claimed_create_command_id: string | null;
  claimed_list_title: string | null;
  claimed_tracked_quantity: number | null;
  claimed_expected_version: number | null;
  claimed_response: unknown | null;
  claimed_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}>;

export type SavedListDiscoveryServices = ReturnType<typeof createSavedListDiscoveryRuntime>;
export type SavedListAdditionResult = Readonly<{
  response: SavedListAdditionResponse;
  createReceipt?: SavedListCommandReceipt;
}>;

export function createSavedListAdditionTokens(): SavedListAdditionTokens {
  return {
    addCommandId: createId("slc") as SavedListCommandId,
    lineId: createId("sll") as SavedListLineId,
    newListId: createId("svl") as SavedListId,
    newListCommandId: createId("slc") as SavedListCommandId,
  };
}

export function createSavedListDiscoveryRuntime(
  deps: Readonly<{
    db: PgQueryable;
    pool?: PgTransactionalPool;
    savedLists: SavedListServices;
    productCatalog: SavedListProductCatalog;
    clock?: () => Date;
  }>,
) {
  const now = deps.clock ?? (() => new Date());
  const owners = createAnonymousOwnerCompatibility(deps.db, deps.pool);

  async function resolveOwner(raw: string, intentId: string | null = null) {
    try {
      raw = savedListCanonicalIdentifier(raw);
      if (!isGuestOwnerId(raw)) throw new Error("Invalid anonymous Saved List owner.");
    } catch {
      throw new SavedListDiscoveryError("invalid-request", "Anonymous Saved List owner is invalid.");
    }
    return owners.resolve(raw, intentId);
  }

  async function expireAnonymousIntents(anonymousOwnerId: string) {
    await deps.db.query(
      `UPDATE collections_anonymous_saved_list_intents
       SET status = 'expired', owner_revision = owner_revision + 1, updated_at = now()
       WHERE anonymous_owner_fingerprint = $1
         AND status = 'active'
         AND expires_at <= now()`,
      [anonymousOwnerId],
    );
  }

  async function getIntent(anonymousOwnerId: string, intentId: string) {
    const ownerId = await resolveOwner(anonymousOwnerId, normalizeRequired(intentId, "Saved List intent is required."));
    await expireAnonymousIntents(ownerId);
    const result = await deps.db.query<AnonymousIntentRow>(
      `SELECT ${anonymousIntentColumns}
       FROM collections_anonymous_saved_list_intents
       WHERE intent_id = $1 AND anonymous_owner_fingerprint = $2`,
      [normalizeRequired(intentId, "Saved List intent is required."), ownerId],
    );
    const row = result.rows[0];
    return row
      ? {
          intent: toIntent(row),
          expectedVersion: row.claimed_expected_version === null ? null : Number(row.claimed_expected_version),
          revision: Number(row.owner_revision),
        }
      : null;
  }

  async function validateProduct(product: SavedListProductSelection) {
    const normalized = normalizeProduct(product);
    let result: Awaited<ReturnType<SavedListProductCatalog["resolveProduct"]>>;
    try {
      result = await deps.productCatalog.resolveProduct(normalized);
    } catch {
      throw new SavedListDiscoveryError("catalog-unavailable", "Catalog Product validation is unavailable.");
    }
    if (result.availability === "missing") {
      throw new SavedListDiscoveryError("product-not-found", "Product was not found in Catalog.");
    }
    if (result.availability === "retired") {
      throw new SavedListDiscoveryError("product-retired", "Retired Products cannot be added to a Saved List.");
    }
    if (result.availability !== "active") {
      throw new SavedListDiscoveryError("catalog-unavailable", "Catalog Product validation is unavailable.");
    }
    if (!result.product) {
      throw new SavedListDiscoveryError("invalid-product", "Catalog rejected this Product selection.");
    }
    const resolved = normalizeProduct(result.product);
    if (stableProductKey(resolved) !== stableProductKey(normalized)) {
      throw new SavedListDiscoveryError("invalid-product", "Catalog resolved a different Product selection.");
    }
    return resolved;
  }

  async function performAddition(
    input: AddProductToSavedListRequest & Readonly<{ ownerAccountId: AccountId }>,
    context: EventStoreContext,
    guestClaim = false,
    retry?: Readonly<{
      expectedVersion: number | null;
      rememberExpectedVersion: (version: number) => Promise<void>;
    }>,
  ): Promise<SavedListAdditionResult> {
    const product = await validateProduct(input.product);
    const trackedQuantity = normalizeTrackedQuantity(input.trackedQuantity);
    // A claim's line id is minted here; any other addition brings its own.
    if (
      !guestClaim &&
      (await isSavedListLineInAnotherList(deps.db, { lineId: input.lineId, listId: input.destination.listId }))
    ) {
      throw new SavedListDiscoveryError("invalid-request", "Saved List line ID is already in use.");
    }
    let listTitle: string;
    let createReceipt: SavedListCommandReceipt | undefined;

    if (input.destination.kind === "new") {
      listTitle = normalizeTitle(input.destination.title);
      const creation = await deps.savedLists.createSavedList(
        {
          commandId: input.destination.createCommandId,
          listId: input.destination.listId,
          ownerAccountId: input.ownerAccountId,
          title: listTitle,
        },
        context,
      );
      createReceipt = creation.receipt;
    } else {
      const snapshot = await deps.savedLists.getOwnerSnapshot(
        { listId: input.destination.listId, ownerAccountId: input.ownerAccountId },
        context,
      );
      if (!snapshot || snapshot.lifecycle !== "active") {
        throw new SavedListDiscoveryError("list-not-found", "Saved List was not found.");
      }
      listTitle = snapshot.title;
    }

    const command = await applyAdditionWithRetry(
      {
        ownerAccountId: input.ownerAccountId,
        listId: input.destination.listId,
        commandId: input.addCommandId,
        lineId: input.lineId,
        product,
        trackedQuantity,
      },
      context,
      retry,
    );
    const lineResult = command.receipt.lineResults[0];
    if (!lineResult || (lineResult.status !== "added" && lineResult.status !== "merged")) {
      throw new SavedListDiscoveryError(
        "list-unavailable",
        lineResult?.error?.message ?? "Product could not be added to the Saved List.",
      );
    }

    return {
      response: {
        command,
        listId: input.destination.listId,
        title: listTitle,
        lineStatus: lineResult.status,
        alreadyClaimed: false,
        analyticsLabel: guestClaim
          ? "saved-list.guest-intent-claimed"
          : input.destination.kind === "new"
            ? "saved-list.created-and-added"
            : lineResult.status === "merged"
              ? "saved-list.merged"
              : "saved-list.added",
      },
      ...(createReceipt ? { createReceipt } : {}),
    };
  }

  async function applyAdditionWithRetry(
    input: Readonly<{
      ownerAccountId: AccountId;
      listId: SavedListId;
      commandId: SavedListCommandId;
      lineId: SavedListLineId;
      product: SavedListProductSelection;
      trackedQuantity: number;
    }>,
    context: EventStoreContext,
    retry?: Readonly<{
      expectedVersion: number | null;
      rememberExpectedVersion: (version: number) => Promise<void>;
    }>,
  ): Promise<SavedListCommandResult> {
    let snapshot = await deps.savedLists.getOwnerSnapshot(
      { listId: input.listId, ownerAccountId: input.ownerAccountId },
      context,
    );
    if (!snapshot || snapshot.lifecycle !== "active") {
      throw new SavedListDiscoveryError("list-not-found", "Saved List was not found.");
    }

    let expectedVersion = retry?.expectedVersion ?? snapshot.version;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await retry?.rememberExpectedVersion(expectedVersion);
      try {
        return await deps.savedLists.applyLineChanges(
          {
            commandId: input.commandId,
            listId: input.listId,
            ownerAccountId: input.ownerAccountId,
            expectedVersion,
            operations: [
              {
                operationId: "discovery-add",
                kind: "add",
                lineId: input.lineId,
                product: input.product,
                trackedQuantity: input.trackedQuantity,
              },
            ],
          },
          context,
        );
      } catch (error) {
        if (!(error instanceof SavedListConcurrencyConflictError) || attempt === 1) {
          throw error;
        }
        snapshot = error.savedList;
        expectedVersion = snapshot.version;
      }
    }
    throw new SavedListDiscoveryError("list-unavailable", "Saved List could not be updated.");
  }

  return {
    listRecent: (ownerAccountId: AccountId) => listRecentSavedLists(deps.db, { ownerAccountId }),
    addProduct: (
      input: AddProductToSavedListRequest & Readonly<{ ownerAccountId: AccountId }>,
      context: EventStoreContext,
    ) => performAddition(input, context),
    async createAnonymousIntent(input: CreateAnonymousSavedListIntentRequest & Readonly<{ anonymousOwnerId: string }>) {
      const anonymousOwnerId = await resolveOwner(input.anonymousOwnerId);
      const sourcePath = normalizeSourcePath(input.sourcePath);
      const sourceSurface = normalizeSurface(input.sourceSurface);
      const product = await validateProduct(input.product);
      const productSummary = normalizeOptional(input.productSummary);
      await expireAnonymousIntents(anonymousOwnerId);

      const existing = await deps.db.query<AnonymousIntentRow>(
        `SELECT ${anonymousIntentColumns}
         FROM collections_anonymous_saved_list_intents
         WHERE anonymous_owner_fingerprint = $1
           AND status = 'active'
           AND expires_at > now()
           AND catalog_catalog_item_id = $2
           AND product_id = $3
           AND selected_options @> $4::jsonb AND selected_options <@ $4::jsonb
         ORDER BY updated_at DESC
         LIMIT 1`,
        [anonymousOwnerId, product.catalogItemId, product.productId, JSON.stringify(product.selectedOptions)],
      );
      const expiresAt = new Date(now().getTime() + ANONYMOUS_SAVED_LIST_TTL_MS).toISOString();

      if (existing.rows[0]) {
        const updated = await deps.db.query<AnonymousIntentRow>(
          `UPDATE collections_anonymous_saved_list_intents
           SET source_path = $2,
               source_surface = $3,
               product_summary = $4,
               expires_at = $5,
               owner_revision = owner_revision + 1,
               updated_at = now()
           WHERE intent_id = $1 AND owner_revision = $6 AND status = 'active'
           RETURNING ${anonymousIntentColumns}`,
          [
            existing.rows[0].intent_id,
            sourcePath,
            sourceSurface,
            productSummary,
            expiresAt,
            existing.rows[0].owner_revision,
          ],
        );
        if (updated.rows[0]) return toIntent(updated.rows[0]);
        const reread = await deps.db.query<AnonymousIntentRow>(
          `SELECT ${anonymousIntentColumns}
           FROM collections_anonymous_saved_list_intents
           WHERE intent_id = $1 AND anonymous_owner_fingerprint = $2`,
          [existing.rows[0].intent_id, anonymousOwnerId],
        );
        const current = reread.rows[0];
        if (!current) {
          throw new SavedListDiscoveryError("intent-not-found", "Saved List addition was not found.");
        }
        if (current.status !== "active") {
          throw new SavedListDiscoveryError("intent-already-claimed", "Saved List addition is no longer available.");
        }
        if (new Date(current.expires_at).getTime() <= now().getTime()) {
          throw new SavedListDiscoveryError("intent-expired", "Saved List addition expired. Save the Product again.");
        }
        return toIntent(current);
      }

      const count = await deps.db.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM collections_anonymous_saved_list_intents
         WHERE anonymous_owner_fingerprint = $1 AND status = 'active' AND expires_at > now()`,
        [anonymousOwnerId],
      );
      if (Number(count.rows[0]?.count ?? 0) >= MAX_ACTIVE_ANONYMOUS_SAVED_LIST_INTENTS) {
        throw new SavedListDiscoveryError(
          "intent-limit-reached",
          "Too many Saved List additions are waiting. Finish registration before saving another Product.",
        );
      }

      const tokens = createSavedListAdditionTokens();
      const inserted = await owners.insert(
        [
          createId("sli"),
          anonymousOwnerId,
          sourcePath,
          sourceSurface,
          product.catalogItemId,
          product.productId,
          JSON.stringify(product.selectedOptions),
          productSummary,
          tokens.addCommandId,
          tokens.lineId,
          expiresAt,
        ],
        input.anonymousOwnerId,
      );
      return toIntent(inserted.rows[0]);
    },
    async prepareAnonymousClaim(
      input: Readonly<{
        anonymousOwnerId: string;
        intentId: string;
        accountId: AccountId;
      }>,
    ): Promise<AnonymousSavedListClaimPreparation> {
      const loaded = await getIntent(input.anonymousOwnerId, input.intentId);
      if (!loaded) {
        throw new SavedListDiscoveryError("intent-not-found", "Saved List addition was not found.");
      }
      const { intent } = loaded;
      if (intent.status === "expired") {
        throw new SavedListDiscoveryError("intent-expired", "Saved List addition expired. Save the Product again.");
      }
      if (intent.claimedAccountId && intent.claimedAccountId !== input.accountId) {
        throw new SavedListDiscoveryError("intent-already-claimed", "Saved List addition is no longer available.");
      }

      const generated = createSavedListAdditionTokens();
      const resumeDestination = claimedDestination(intent);
      return {
        intent,
        recentLists: await listRecentSavedLists(deps.db, { ownerAccountId: input.accountId }),
        tokens: {
          addCommandId: intent.addCommandId,
          lineId: intent.lineId,
          newListId: resumeDestination?.listId ?? generated.newListId,
          newListCommandId:
            resumeDestination?.kind === "new" ? resumeDestination.createCommandId : generated.newListCommandId,
        },
        resumeDestination,
      };
    },
    async claimAnonymousIntent(
      input: Readonly<{
        anonymousOwnerId: string;
        intentId: string;
        accountId: AccountId;
        destination: SavedListDestination;
        trackedQuantity: number;
        sourceSurface: SavedListDiscoverySurface;
      }>,
      context: EventStoreContext,
    ) {
      if (context.audit.forAccountId !== input.accountId)
        throw new SavedListDiscoveryError("intent-not-found", "Saved List addition was not found.");
      const loaded = await getIntent(input.anonymousOwnerId, input.intentId);
      if (!loaded) {
        throw new SavedListDiscoveryError("intent-not-found", "Saved List addition was not found.");
      }
      const { intent } = loaded;
      if (intent.status === "expired") {
        throw new SavedListDiscoveryError("intent-expired", "Saved List addition expired. Save the Product again.");
      }
      if (intent.claimedAccountId && intent.claimedAccountId !== input.accountId) {
        throw new SavedListDiscoveryError("intent-already-claimed", "Saved List addition is no longer available.");
      }

      const trackedQuantity = normalizeTrackedQuantity(input.trackedQuantity);
      const destination = normalizeDestination(input.destination);
      if (intent.status !== "active") {
        assertMatchingClaim(intent, input.accountId, destination, trackedQuantity);
      }
      if (intent.status === "claimed") {
        const command = await deps.savedLists.readLineChangesReceipt(
          {
            commandId: intent.addCommandId,
            listId: destination.listId,
            ownerAccountId: input.accountId,
            expectedVersion: loaded.expectedVersion ?? 1,
            operations: [
              {
                operationId: "discovery-add",
                kind: "add",
                lineId: intent.lineId,
                product: intent.product,
                trackedQuantity,
              },
            ],
          },
          context,
        );
        const line = command?.receipt.lineResults[0];
        if (!command || !line || (line.status !== "added" && line.status !== "merged"))
          throw new SavedListDiscoveryError("list-unavailable", "Saved List addition has no matching receipt.");
        if (
          destination.kind === "new" &&
          !(await deps.savedLists.readCreationReceipt(
            {
              commandId: destination.createCommandId,
              listId: destination.listId,
              ownerAccountId: input.accountId,
              title: destination.title,
            },
            context,
          ))
        )
          throw new SavedListDiscoveryError("list-unavailable", "Saved List addition has no matching receipt.");
        return {
          command,
          listId: destination.listId,
          title: command.savedList.title,
          lineStatus: line.status,
          alreadyClaimed: true,
          analyticsLabel: "saved-list.guest-intent-claimed" as const,
        };
      }
      if (destination.kind === "existing") {
        const target = await deps.savedLists.getOwnerSnapshot(
          { listId: destination.listId, ownerAccountId: input.accountId },
          context,
        );
        if (!target || target.lifecycle !== "active") {
          throw new SavedListDiscoveryError("list-not-found", "Saved List was not found.");
        }
      } else {
        normalizeTitle(destination.title);
      }
      await validateProduct(intent.product);
      let revision = loaded.revision;

      if (intent.status === "active") {
        const reserved = await deps.db.query<AnonymousIntentRow>(
          `UPDATE collections_anonymous_saved_list_intents
           SET status = 'claiming',
               claimed_account_id = $3,
               claimed_list_id = $4,
               claimed_create_command_id = $5,
               claimed_list_title = $6,
               claimed_tracked_quantity = $7,
               owner_revision = owner_revision + 1,
               updated_at = now()
           WHERE intent_id = $1
             AND anonymous_owner_fingerprint = $2
             AND owner_revision = $8
             AND status = 'active'
             AND expires_at > now()
           RETURNING ${anonymousIntentColumns}`,
          [
            intent.intentId,
            intent.anonymousOwnerFingerprint,
            input.accountId,
            destination.listId,
            destination.kind === "new" ? destination.createCommandId : null,
            destination.kind === "new" ? destination.title : null,
            trackedQuantity,
            loaded.revision,
          ],
        );
        if (!reserved.rows[0]) {
          throw new SavedListDiscoveryError("intent-already-claimed", "Saved List addition is no longer available.");
        }
        revision = Number(reserved.rows[0].owner_revision);
      }

      const { response } = await performAddition(
        {
          ownerAccountId: input.accountId,
          destination,
          addCommandId: intent.addCommandId,
          lineId: intent.lineId,
          product: intent.product,
          trackedQuantity,
          sourceSurface: normalizeSurface(input.sourceSurface),
        },
        context,
        true,
        {
          expectedVersion: loaded.expectedVersion,
          rememberExpectedVersion: async (version) => {
            const remembered = await deps.db.query<{ owner_revision: number }>(
              `UPDATE collections_anonymous_saved_list_intents
               SET claimed_expected_version = $5, owner_revision = owner_revision + 1, updated_at = now()
               WHERE intent_id = $1
                 AND anonymous_owner_fingerprint = $2
                 AND claimed_account_id = $3
                 AND claimed_list_id = $4
                 AND status = 'claiming' AND owner_revision = $6
               RETURNING owner_revision`,
              [
                intent.intentId,
                intent.anonymousOwnerFingerprint,
                input.accountId,
                destination.listId,
                version,
                revision,
              ],
            );
            if (!remembered.rows[0])
              throw new SavedListDiscoveryError(
                "intent-already-claimed",
                "Saved List addition is no longer available.",
              );
            revision = Number(remembered.rows[0].owner_revision);
          },
        },
      );
      const completed = await deps.db.query<{ owner_revision: number }>(
        `UPDATE collections_anonymous_saved_list_intents
         SET status = 'claimed',
             claimed_response = $5::jsonb,
             claimed_at = COALESCE(claimed_at, now()),
             owner_revision = owner_revision + 1,
             updated_at = now()
         WHERE intent_id = $1
           AND anonymous_owner_fingerprint = $2
           AND claimed_account_id = $3
           AND claimed_list_id = $4 AND status = 'claiming' AND owner_revision = $6
         RETURNING owner_revision`,
        [
          intent.intentId,
          intent.anonymousOwnerFingerprint,
          input.accountId,
          destination.listId,
          JSON.stringify(response),
          revision,
        ],
      );
      if (!completed.rows[0])
        throw new SavedListDiscoveryError("intent-already-claimed", "Saved List addition is no longer available.");
      return response;
    },
  };
}

function normalizeDestination(destination: SavedListDestination): SavedListDestination {
  const listId = normalizeRequired(destination.listId, "Saved List is required.") as SavedListId;
  return destination.kind === "new"
    ? {
        kind: "new",
        listId,
        createCommandId: normalizeRequired(
          destination.createCommandId,
          "Saved List create command is required.",
        ) as SavedListCommandId,
        title: normalizeTitle(destination.title),
      }
    : { kind: "existing", listId };
}

function claimedDestination(intent: AnonymousSavedListIntent): SavedListDestination | null {
  if (!intent.claimedListId) return null;
  return intent.claimedCreateCommandId && intent.claimedListTitle
    ? {
        kind: "new",
        listId: intent.claimedListId,
        createCommandId: intent.claimedCreateCommandId,
        title: intent.claimedListTitle,
      }
    : { kind: "existing", listId: intent.claimedListId };
}

function assertMatchingClaim(
  intent: AnonymousSavedListIntent,
  accountId: AccountId,
  destination: SavedListDestination,
  trackedQuantity: number,
) {
  const existing = claimedDestination(intent);
  const matches =
    intent.claimedAccountId === accountId &&
    existing?.kind === destination.kind &&
    existing?.listId === destination.listId &&
    intent.claimedTrackedQuantity === trackedQuantity &&
    (existing?.kind !== "new" ||
      (destination.kind === "new" &&
        existing.createCommandId === destination.createCommandId &&
        existing.title === destination.title));
  if (!matches) {
    throw new SavedListDiscoveryError("intent-already-claimed", "Saved List addition is already being claimed.");
  }
}

function toIntent(row: AnonymousIntentRow): AnonymousSavedListIntent {
  return {
    intentId: row.intent_id,
    anonymousOwnerFingerprint: row.anonymous_owner_fingerprint,
    sourcePath: row.source_path,
    sourceSurface: row.source_surface,
    product: normalizeProduct({
      catalogItemId: row.catalog_catalog_item_id as SavedListProductSelection["catalogItemId"],
      productId: row.product_id as SavedListProductSelection["productId"],
      selectedOptions: Array.isArray(row.selected_options)
        ? (row.selected_options as SavedListProductSelection["selectedOptions"])
        : [],
    }),
    productSummary: row.product_summary,
    addCommandId: row.add_command_id as SavedListCommandId,
    lineId: row.line_id as SavedListLineId,
    status: row.status,
    claimedAccountId: row.claimed_account_id as AccountId | null,
    claimedListId: row.claimed_list_id as SavedListId | null,
    claimedCreateCommandId: row.claimed_create_command_id as SavedListCommandId | null,
    claimedListTitle: row.claimed_list_title,
    claimedTrackedQuantity: row.claimed_tracked_quantity === null ? null : Number(row.claimed_tracked_quantity),
    claimedAt: toIso(row.claimed_at),
    expiresAt: toIso(row.expires_at)!,
    createdAt: toIso(row.created_at)!,
    updatedAt: toIso(row.updated_at)!,
  };
}

function normalizeProduct(product: SavedListProductSelection): SavedListProductSelection {
  try {
    const [catalogItemId, productId, options] = savedListCanonicalProduct(product);
    return {
      catalogItemId: catalogItemId as SavedListProductSelection["catalogItemId"],
      productId: productId as SavedListProductSelection["productId"],
      selectedOptions: options.map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
    };
  } catch {
    throw new SavedListDiscoveryError("invalid-product", "Saved List Product selection is invalid.");
  }
}

function stableProductKey(product: SavedListProductSelection) {
  return JSON.stringify(normalizeProduct(product));
}

function normalizeTrackedQuantity(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > savedListLimits.maximumTrackedQuantity) {
    throw new SavedListDiscoveryError("invalid-request", "Tracked Quantity must be a supported positive whole number.");
  }
  return value;
}

function normalizeTitle(value: string) {
  try {
    return savedListCanonicalTitle(value);
  } catch {
    throw new SavedListDiscoveryError("invalid-request", "Saved List title is invalid.");
  }
}

function normalizeSourcePath(value: string) {
  const path = normalizeRequired(value, "Saved List source path is required.");
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 2_000) {
    throw new SavedListDiscoveryError("invalid-request", "Saved List source path is invalid.");
  }
  return path;
}

function normalizeSurface(value: SavedListDiscoverySurface) {
  if (value !== "search" && value !== "item-detail") {
    throw new SavedListDiscoveryError("invalid-request", "Saved List source surface is invalid.");
  }
  return value;
}

function normalizeOptional(value: string | null | undefined) {
  const normalized = value?.trim() ?? "";
  return normalized ? normalized.slice(0, 500) : null;
}

function normalizeRequired(value: unknown, message: string) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new SavedListDiscoveryError("invalid-request", message);
  return normalized;
}

function toIso(value: string | null) {
  return value === null ? null : new Date(value).toISOString();
}

function createAnonymousOwnerCompatibility(db: PgQueryable, pool?: PgTransactionalPool) {
  const write = <T>(operation: (tx: PgQueryable) => Promise<T>) =>
    pool ? withPgTransaction(pool, operation) : operation(db);
  return {
    async resolve(rawOwner: string, intentId: string | null = null): Promise<string> {
      const raw = savedListCanonicalIdentifier(rawOwner);
      if (!isGuestOwnerId(raw)) throw new Error("Invalid anonymous Saved List owner.");
      const fingerprint = savedListFingerprint(["collections.anonymous-owner.v1", raw]);
      return write(async (tx) => {
        const activation = pool ? await readAnonymousOwnerActivation(tx) : { activated_at: null };
        const legacy = await tx.query<{ intent_id: string; owner_revision: number }>(
          `SELECT intent_id, owner_revision FROM collections_anonymous_saved_list_intents
           WHERE anonymous_owner_id = $1 AND anonymous_owner_fingerprint IS NULL
             AND (intent_id = $2 OR ($2::text IS NULL AND status = 'active'))`,
          [raw, intentId],
        );
        for (const row of legacy.rows) {
          await tx.query(
            `UPDATE collections_anonymous_saved_list_intents
             SET anonymous_owner_fingerprint = $3,
                 anonymous_owner_id = CASE WHEN $5::boolean THEN NULL ELSE anonymous_owner_id END,
                 owner_revision = owner_revision + 1
             WHERE intent_id = $1 AND owner_revision = $2
               AND anonymous_owner_id = $4 AND anonymous_owner_fingerprint IS NULL`,
            [row.intent_id, row.owner_revision, fingerprint, raw, Boolean(activation.activated_at)],
          );
        }
        return fingerprint;
      });
    },
    async insert(values: readonly unknown[], rawOwner: string) {
      return write(async (tx) => {
        if (pool) await readAnonymousOwnerActivation(tx);
        return tx.query<AnonymousIntentRow>(
          `INSERT INTO collections_anonymous_saved_list_intents (
             intent_id, anonymous_owner_fingerprint, source_path, source_surface,
             catalog_catalog_item_id, product_id, selected_options, product_summary,
             add_command_id, line_id, expires_at, anonymous_owner_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11,
             CASE WHEN (SELECT activated_at IS NULL FROM collections_anonymous_owner_activation WHERE singleton = true)
               THEN $12 ELSE NULL END)
           RETURNING ${anonymousIntentColumns}`,
          [...values, savedListCanonicalIdentifier(rawOwner)],
        );
      });
    },
  };
}
