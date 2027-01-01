import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { t } from "@chase-sets/localization";
import { internalErrorResponse } from "@chase-sets/http/responses";
import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { isInternalFailure, loggableFailure } from "@chase-sets/platform-runtime/internal-failure";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import type { InventoryApiEnv } from "../../../api";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { withInventorySystemHoldReleaseAuthority, type InventoryHoldServices } from "./runtime";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, CheckoutSessionId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import type { InventoryHoldId } from "../../../support/runtime-support/common";
import type {
  InventoryCheckoutLineAuthority,
  InventoryCheckoutReservationAuthority,
} from "./checkout-reservation-authority";
import {
  CHECKOUT_RESERVATION_BATCH_BUDGET_MS,
  type CheckoutReservationBatchResult,
} from "./checkout-reservation-batch";
import {
  withInventoryMutationAttempt,
  withInventoryMutationTargetAccount,
  withInventoryMutationChildAttempt,
  type createInventoryMutationRuntime,
} from "../../../support/runtime-support/mutation-attempt";

const CHECKOUT_RESERVATION_TTL_MS = 15 * 60 * 1000;
const CHECKOUT_RESERVATION_EXTENSION_MS = 5 * 60 * 1000;
const CHECKOUT_RESERVATION_EXTENSION_CAP = 3;
const CHECKOUT_RESERVATION_ATTEMPT_SEARCH_LIMIT = 25;

type InventoryHoldReadModel = NonNullable<Awaited<ReturnType<InventoryHoldServices["getHold"]>>>;

function checkoutReservationHoldId(
  input: Readonly<{
    checkoutSessionId: string;
    lineKey: string;
    inventoryItemId: string;
    reservationAttempt: number;
  }>,
) {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        schema: "inventory.checkout-reservation.v1",
        checkoutSessionId: input.checkoutSessionId,
        lineKey: input.lineKey,
        inventoryItemId: input.inventoryItemId,
        ...(input.reservationAttempt > 1 ? { reservationAttempt: input.reservationAttempt } : {}),
      }),
    )
    .digest("hex")
    .slice(0, 32);
  return parseTypedId(`hld_checkout_${digest}`, "hld");
}

function checkoutReservationExpiresAt(now = new Date()) {
  return new Date(now.getTime() + CHECKOUT_RESERVATION_TTL_MS).toISOString();
}

function checkoutReservationExtensionExpiresAt(now = new Date()) {
  return new Date(now.getTime() + CHECKOUT_RESERVATION_EXTENSION_MS).toISOString();
}

function normalizeCheckoutReservationAttempt(value: unknown) {
  const parsed = Number(value ?? 1);
  return Number.isFinite(parsed) ? Math.max(1, Math.trunc(parsed)) : 1;
}

function checkoutReservationMatches(
  hold: InventoryHoldReadModel,
  input: Readonly<{
    checkoutSessionId: string;
    lineKey: string;
    inventoryItemId: string;
    quantity: number;
  }>,
) {
  return (
    hold.purpose === "checkout" &&
    hold.item_id === input.inventoryItemId &&
    hold.quantity === input.quantity &&
    hold.source_ref &&
    "checkoutSessionId" in hold.source_ref &&
    hold.source_ref.checkoutSessionId === input.checkoutSessionId &&
    hold.source_ref.lineKey === input.lineKey
  );
}

function checkoutReservationIsCurrent(hold: InventoryHoldReadModel, nowMs: number) {
  const expiresAtMs = Date.parse(hold.expires_at ?? "");
  return hold.status === "active" && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

/**
 * Whether Inventory itself refuses what a checkout asked. After any other error nobody knows if the change was
 * stored, and only a 500 makes Checkout look. The general error handler answers a lock or connection failure with 409.
 */
function isRefusal(error: unknown): error is InventoryDomainError {
  return error instanceof InventoryDomainError && !isInternalFailure(error);
}

function outcomeUnknown(c: Context, doing: string, error: unknown) {
  console.error(`Inventory could not tell whether ${doing}:`, loggableFailure(error));
  return c.json(internalErrorResponse(), 500);
}

export function inventoryHoldRoutes(services: InventoryHoldServices) {
  const app = new Hono<InventoryApiEnv>();

  app.post("/:id/release", async (c) => {
    const actor = c.get("actor");
    let result: Awaited<ReturnType<InventoryHoldServices["releaseHold"]>>;
    try {
      result = await services.releaseHold(
        {
          accountId: actor.accountId,
          holdId: parseTypedIdBoundary(c.req.param("id"), "hld", "holdId"),
          releaseReason: "manual",
        },
        c.get("context"),
      );
    } catch (error) {
      if (
        error instanceof InventoryDomainError &&
        error.message === "Only manual inventory holds can be released by sellers."
      ) {
        return c.json(
          {
            error: {
              code: "inventory_hold_not_seller_releasable",
              message: t("inventory.features.holds.api.route.only.manual.holds.can.be.released.by.sellers"),
            },
          },
          400,
        );
      }
      throw error;
    }

    return c.json({
      id: result.holdId,
      version: result.version,
    });
  });

  return app;
}

export function inventoryCheckoutReservationRoutes(
  services: InventoryHoldServices,
  authority?: InventoryCheckoutReservationAuthority,
  mutations?: ReturnType<typeof createInventoryMutationRuntime>,
) {
  const app = new Hono<InventoryApiEnv>();

  type ReservationLine = Readonly<{
    lineKey: string;
    inventoryItemId: InventoryItemId;
    sellerAccountId: AccountId;
    quantity: number;
    reservationAttempt: number;
  }>;

  function reservationLine(line: Readonly<Record<string, unknown>>): ReservationLine {
    return {
      lineKey: String(line.lineKey ?? "").trim(),
      inventoryItemId: parseTypedIdBoundary(line.inventoryItemId, "inv", "inventoryItemId"),
      sellerAccountId: parseTypedIdBoundary(line.sellerAccountId, "acc", "sellerAccountId"),
      quantity: Number(line.quantity ?? 0),
      reservationAttempt: normalizeCheckoutReservationAttempt(line.reservationAttempt),
    };
  }

  /** Holds one line under the attempt `caller` names, in a transaction of its own. */
  async function reserve(
    checkoutSessionId: CheckoutSessionId,
    { lineKey, inventoryItemId, sellerAccountId, quantity, reservationAttempt }: ReservationLine,
    caller: EventStoreContext,
    readAuthority: () => Promise<InventoryCheckoutLineAuthority | null | undefined>,
  ) {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = checkoutReservationExpiresAt(now);

    try {
      const authorized = await (await readAuthority())?.({ lineKey, inventoryItemId, quantity });
      if (!authorized || authorized.accountId !== sellerAccountId)
        return { status: 404, body: { error: { code: "checkout_reservation_unavailable" } } } as const;
      const context = withInventoryMutationTargetAccount(caller, authorized.accountId);
      const work = async () => {
        if (authorized.canMutate === false) throw new InventoryDomainError("Checkout reservation is unavailable.");
        await services.expireDueCheckoutHolds({ now: nowIso, limit: 100, accountId: sellerAccountId }, context);

        let holdId: InventoryHoldId | null = null;
        for (
          let attempt = reservationAttempt;
          attempt < reservationAttempt + CHECKOUT_RESERVATION_ATTEMPT_SEARCH_LIMIT;
          attempt += 1
        ) {
          const candidateHoldId = checkoutReservationHoldId({
            checkoutSessionId,
            lineKey,
            inventoryItemId,
            reservationAttempt: attempt,
          });
          const existing = await services.getHold(candidateHoldId, sellerAccountId);
          if (!existing) {
            holdId = candidateHoldId;
            break;
          }

          if (
            checkoutReservationMatches(existing, { checkoutSessionId, lineKey, inventoryItemId, quantity }) &&
            checkoutReservationIsCurrent(existing, now.getTime())
          ) {
            return {
              holdId: existing.hold_id,
              sellerAccountId,
              inventoryItemId,
              lineKey,
              quantity: existing.quantity,
              expiresAt: existing.expires_at,
              extensionCount: existing.extension_count,
              status: "active",
            };
          }

          // A hold whose time is up holds nothing, even while the read model still lists it as active.
          if (checkoutReservationIsCurrent(existing, now.getTime())) {
            throw new InventoryDomainError("Checkout reservation already exists for different stock.");
          }
        }
        if (!holdId) {
          throw new InventoryDomainError("Checkout reservation attempts are exhausted.");
        }

        const result = await services.createHold(
          {
            holdId,
            accountId: sellerAccountId,
            itemId: inventoryItemId,
            quantity,
            reason: "Checkout reservation",
            notes: null,
            purpose: "checkout",
            sourceRef: {
              checkoutSessionId,
              lineKey,
            },
            expiresAt,
          },
          mutations ? withInventoryMutationChildAttempt(context, "checkout-hold") : context,
        );

        return {
          holdId: result.holdId,
          sellerAccountId,
          inventoryItemId,
          lineKey,
          quantity,
          expiresAt,
          extensionCount: 0,
          status: "active",
        };
      };
      const result = mutations
        ? await mutations.execute(
            "hold-create",
            `${checkoutSessionId}/${lineKey}/${reservationAttempt}`,
            sellerAccountId,
            {
              holdId: checkoutReservationHoldId({ checkoutSessionId, lineKey, inventoryItemId, reservationAttempt }),
              accountId: sellerAccountId,
              itemId: inventoryItemId,
              quantity,
              reason: "Checkout reservation",
              notes: null,
              purpose: "checkout",
              sourceRef: { checkoutSessionId, lineKey },
              expiresAt: null,
            },
            context,
            work,
          )
        : await work();
      return { status: 201, body: result } as const;
    } catch (error) {
      if (!isRefusal(error)) throw error;
      return {
        status: 409,
        body: {
          error: {
            code: error.message.includes("available quantity")
              ? "checkout_reservation_unavailable"
              : "validation_failed",
            message: t("inventory.checkoutReservation.unavailable"),
          },
        },
      } as const;
    }
  }

  app.post("/", async (c) => {
    const body = await c.req.json();
    const checkoutSessionId = parseTypedIdBoundary(body.checkoutSessionId, "chk", "checkoutSessionId");
    const line = reservationLine(body);
    const context = c.get("context");
    try {
      const answer = await reserve(checkoutSessionId, line, context, async () =>
        authority?.({ checkoutSessionId, context }),
      );
      return c.json(answer.body, answer.status);
    } catch (error) {
      return outcomeUnknown(c, "a checkout line is held", error);
    }
  });

  // The same as one request per line, in order, with the checkout read once for all of them.
  app.post("/batch", async (c) => {
    const body = await c.req.json();
    const checkoutSessionId = parseTypedIdBoundary(body.checkoutSessionId, "chk", "checkoutSessionId");
    const context = c.get("context");
    const lines = (body.lines as readonly Readonly<Record<string, unknown>>[]).map((line) => ({
      line: reservationLine(line),
      context: withInventoryMutationAttempt(context, String(line.mutationAttemptId ?? "")),
    }));
    const startedAt = Date.now();
    let checkout: Promise<InventoryCheckoutLineAuthority | null> | undefined;
    const readAuthority = async () => (checkout ??= authority?.({ checkoutSessionId, context }));

    const results: CheckoutReservationBatchResult[] = [];
    let stopped = false;
    for (const { line, context: attempt } of lines) {
      // The first line is always tried, so asking again always gets further.
      if (stopped || (results.length > 0 && Date.now() - startedAt >= CHECKOUT_RESERVATION_BATCH_BUDGET_MS)) {
        results.push({ outcome: "not-tried" });
        continue;
      }
      let answer: Awaited<ReturnType<typeof reserve>>;
      try {
        answer = await reserve(checkoutSessionId, line, attempt, readAuthority);
      } catch (error) {
        console.error("Inventory could not tell whether a checkout line is held:", loggableFailure(error));
        results.push({ outcome: "unconfirmed" });
        stopped = true;
        continue;
      }
      if (answer.status === 201) {
        results.push({ outcome: "held", reservation: answer.body });
        continue;
      }
      results.push({ outcome: "refused", status: answer.status, body: answer.body });
      // Stock somebody else took leaves the other lines to ask for. Anything else ends the checkout's confirm.
      stopped = answer.status !== 409 || answer.body.error.code !== "checkout_reservation_unavailable";
    }
    return c.json({ results });
  });

  app.post("/:id/extend", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const expiresAt = checkoutReservationExtensionExpiresAt();

    try {
      const existing =
        typeof body?.checkoutSessionId === "string" && body.checkoutSessionId.trim()
          ? await services.getCheckoutHold(c.req.param("id"), body.checkoutSessionId)
          : null;
      if (!existing) {
        return c.json({ error: { code: "checkout_reservation_not_found" } }, 404);
      }
      const sellerAccountId = existing.account_id;
      const checkout = await authority?.({
        checkoutSessionId: body.checkoutSessionId,
        context: c.get("context"),
      });
      const authorized = await checkout?.({
        lineKey: existing.source_ref && "lineKey" in existing.source_ref ? existing.source_ref.lineKey : "",
        inventoryItemId: existing.item_id,
        quantity: existing.quantity,
        operation: "extend",
      });
      if (!authorized || authorized.accountId !== sellerAccountId)
        return c.json({ error: { code: "checkout_reservation_not_found" } }, 404);
      if (authorized.canMutate === false)
        return c.json({ error: { code: "checkout_reservation_extension_unavailable" } }, 409);
      const result = await services.extendCheckoutHold(
        {
          accountId: sellerAccountId,
          holdId: c.req.param("id"),
          expiresAt,
          maxExtensionCount: CHECKOUT_RESERVATION_EXTENSION_CAP,
        },
        withInventoryMutationTargetAccount(c.get("context"), sellerAccountId),
      );

      const hold = await services.getHold(result.holdId, sellerAccountId);
      return c.json({
        holdId: result.holdId,
        sellerAccountId,
        inventoryItemId: hold?.item_id ?? null,
        lineKey:
          hold?.source_ref && "lineKey" in hold.source_ref ? hold.source_ref.lineKey : String(body.lineKey ?? ""),
        quantity: hold?.quantity ?? null,
        expiresAt,
        extensionCount: hold?.extension_count ?? null,
        status: "active",
      });
    } catch (error) {
      if (!isRefusal(error)) return outcomeUnknown(c, "a checkout hold has more time", error);
      return c.json(
        {
          error: {
            code: "checkout_reservation_extension_unavailable",
            message: t("inventory.checkoutReservation.extensionUnavailable"),
          },
        },
        409,
      );
    }
  });

  app.post("/:id/release", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const holdId = c.req.param("id");

    try {
      const existing =
        typeof body?.checkoutSessionId === "string" && body.checkoutSessionId.trim()
          ? await services.getCheckoutHold(holdId, body.checkoutSessionId)
          : null;
      if (!existing) {
        return c.json({ error: { code: "checkout_reservation_not_found" } }, 404);
      }
      const sellerAccountId = existing.account_id;
      const checkout = await authority?.({
        checkoutSessionId: body.checkoutSessionId,
        context: c.get("context"),
      });
      const authorized = await checkout?.({
        lineKey: existing.source_ref && "lineKey" in existing.source_ref ? existing.source_ref.lineKey : "",
        inventoryItemId: existing.item_id,
        quantity: existing.quantity,
        operation: "release",
      });
      if (!authorized || authorized.accountId !== sellerAccountId)
        return c.json({ error: { code: "checkout_reservation_not_found" } }, 404);
      const context = withInventoryMutationTargetAccount(c.get("context"), sellerAccountId);
      const work = async () => {
        if (existing.status === "released" && existing.release_reason === "checkout-cancelled") {
          return {
            holdId,
            sellerAccountId,
            inventoryItemId: existing.item_id,
            lineKey:
              existing.source_ref && "lineKey" in existing.source_ref
                ? existing.source_ref.lineKey
                : String(body.lineKey ?? ""),
            quantity: existing.quantity,
            expiresAt: existing.expires_at,
            extensionCount: existing.extension_count,
            status: "released",
          };
        }
        if (existing.status !== "active") {
          return {
            holdId,
            sellerAccountId,
            inventoryItemId: existing.item_id,
            lineKey:
              existing.source_ref && "lineKey" in existing.source_ref
                ? existing.source_ref.lineKey
                : String(body.lineKey ?? ""),
            quantity: existing.quantity,
            expiresAt: existing.expires_at,
            extensionCount: existing.extension_count,
            status: existing.status,
          };
        }

        const result = await services.releaseHold(
          {
            accountId: sellerAccountId,
            holdId,
            releaseReason: "checkout-cancelled",
          },
          withInventorySystemHoldReleaseAuthority(
            mutations ? withInventoryMutationChildAttempt(context, "checkout-release") : context,
          ),
        );
        const released = await services.getHold(result.holdId, sellerAccountId);

        return {
          holdId: result.holdId,
          sellerAccountId,
          inventoryItemId: released?.item_id ?? existing.item_id,
          lineKey:
            released?.source_ref && "lineKey" in released.source_ref
              ? released.source_ref.lineKey
              : existing.source_ref && "lineKey" in existing.source_ref
                ? existing.source_ref.lineKey
                : String(body.lineKey ?? ""),
          quantity: released?.quantity ?? existing.quantity,
          expiresAt: released?.expires_at ?? existing.expires_at,
          extensionCount: released?.extension_count ?? existing.extension_count,
          status: "released",
        };
      };
      const result = mutations
        ? await mutations.execute(
            "hold-release",
            holdId,
            sellerAccountId,
            { accountId: sellerAccountId, holdId, releaseReason: "checkout-cancelled" },
            context,
            work,
          )
        : await work();
      return c.json(result);
    } catch (error) {
      if (!isRefusal(error)) return outcomeUnknown(c, "a checkout hold was let go", error);
      return c.json(
        {
          error: {
            code: "checkout_reservation_release_unavailable",
            message: t("inventory.checkoutReservation.releaseUnavailable"),
          },
        },
        409,
      );
    }
  });

  return app;
}
