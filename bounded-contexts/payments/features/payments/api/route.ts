import {
  createConfiguredInMemoryRateLimiter,
  publicClientRequestKey,
  rateLimitExceededJsonResponse,
} from "@chase-sets/http/rate-limit";
import { t } from "@chase-sets/localization";
import { Hono, type Context, type TypedResponse } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isDomainError } from "@chase-sets/platform-runtime/error-handler";
import { resolveClientAddress, resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import { isProviderFailure, loggableProviderFailure } from "@chase-sets/platform-runtime/provider-failure";
import { isUnhandledVariant } from "@chase-sets/primitives/unhandled-variant";
import { SETUP_NOT_CONFIRMED } from "./setup-confirmation";
import { paymentWebhookErrorFromUnknown } from "./webhook-errors";
import {
  buyerPayment,
  PaymentDeclineLimitUnavailableError,
  PaymentsRateLimitExceededError,
  startedPayment,
  type PaymentServices,
} from "./runtime";
import { normalizeRequestedBalanceCreditAmount } from "./balance-credit-request";
import type { AccountId, OrderId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import type { AgenticProcessorPaymentInput, PaymentProcessorPublicConfig } from "@chase-sets/payment-processing";
import { DeferredPaymentNotSent } from "@chase-sets/payment-processing";
import { parseProviderModeObservation, type ProviderModeObservation } from "./contracts";
import { ProviderWriteRefused } from "@chase-sets/evidence-window-provider-write";
import { PaymentsDomainError } from "../../../support/runtime-support/common";

export type PaymentsApiEnv = AuthenticatedApiEnv;

export type CreateAccountPaymentRequest = Readonly<{
  orderIds: readonly string[];
  currencyCode?: string;
  sourceContext?: string | null;
  sourceReferenceId?: string | null;
  requestedBalanceCreditAmount?: string | null;
  paymentMethodCategory?: string | null;
  marketplaceCheckoutFeeQuoteFingerprint?: string | null;
  confirmationTokenId?: string | null;
  savedCheckoutInstrumentId?: string | null;
  savePaymentMethodForFuture?: boolean;
  returnUrlPath?: string | null;
  agenticPayment?: AgenticProcessorPaymentInput["agenticPayment"] | null;
}>;

/**
 * One Saved Checkout Instrument Attempt: the loader's account and a canonical UUIDv4 minted per
 * form before its first submit. Retrying with the same pair replays; it never re-sends.
 */
export type SavedPaymentMethodAttempt = Readonly<{ accountId: string; attemptId: string }>;

export type CreateSavedPaymentSetupSessionRequest = SavedPaymentMethodAttempt &
  Readonly<{ returnUrlPath?: string | null }>;

/**
 * Declares the JSON body a client sends so the route-typed payments client checks it, and returns the handler
 * unchanged. Nothing is validated: handlers still parse `c.req.json()` leniently, after their access checks. It
 * wraps the handler rather than adding a middleware, because a second handler on a route is a collision in the
 * platform API route-table census. The wrapped handler cannot see its route's path, so a route that reads path
 * params repeats that path as `P` to keep `c.req.param` typed.
 */
function jsonInput<T, P extends string = string>() {
  return <R>(handler: (c: Context<PaymentsApiEnv, P, { in: { json: T }; out: {} }>) => R) => handler;
}

type PaymentsActor = NonNullable<PaymentsApiEnv["Variables"]["actor"]>;
type PaymentPermission = "orders.view" | "orders.manage";
type PaymentAccessOptions = Readonly<{ allowGuestCheckout?: boolean }>;
type PaymentAccessDenial = Readonly<{
  status: 401 | 403;
  body: Readonly<{ error: Readonly<{ code: "authentication_required" | "authorization_forbidden"; message: string }> }>;
}>;

function paymentAccessDecision(
  actor: PaymentsApiEnv["Variables"]["actor"],
  permission: PaymentPermission,
  options: PaymentAccessOptions,
): Readonly<{ actor: PaymentsActor; denial: null }> | Readonly<{ actor: null; denial: PaymentAccessDenial }> {
  if (!actor) {
    return {
      actor: null,
      denial: {
        status: 401,
        body: {
          error: {
            code: "authentication_required",
            message: t("payments.features.payments.api.route.authentication.required"),
          },
        },
      },
    };
  }

  if (!actor.permissions.includes(permission)) {
    if (options.allowGuestCheckout && actor.permissions.includes("guest-checkout.manage")) {
      return { actor, denial: null };
    }

    return {
      actor: null,
      denial: {
        status: 403,
        body: {
          error: { code: "authorization_forbidden", message: t("payments.features.payments.api.route.forbidden") },
        },
      },
    };
  }

  return { actor, denial: null };
}

function requirePaymentAccess(
  c: {
    get(key: "actor"): PaymentsApiEnv["Variables"]["actor"];
  },
  permission: PaymentPermission,
  options: PaymentAccessOptions = {},
) {
  const access = paymentAccessDecision(c.get("actor"), permission, options);
  if (access.denial) {
    return {
      actor: null,
      response: new Response(JSON.stringify(access.denial.body), {
        status: access.denial.status,
        headers: { "Content-Type": "application/json" },
      }),
    };
  }

  return { actor: access.actor, response: null };
}

/** The handler form of `requirePaymentAccess`: a denial is a typed reply, so it keeps the route's response types. */
function paymentAccess(c: Context<PaymentsApiEnv>, permission: PaymentPermission, options: PaymentAccessOptions = {}) {
  const access = paymentAccessDecision(c.get("actor"), permission, options);
  return access.denial
    ? { actor: null, reply: c.json(access.denial.body, access.denial.status) }
    : { actor: access.actor, reply: null };
}

function providerWebhookFailureResponse(c: { json: (body: unknown, status?: number) => Response }, error: unknown) {
  const classified = paymentWebhookErrorFromUnknown(error);
  const ignored =
    classified.failureClass === "unknown-event" ||
    classified.failureClass === "schema-mismatch" ||
    classified.failureClass === "inbox-conflict";
  const status = ignored ? 200 : 400;
  if (ignored) {
    return c.json(
      {
        received: true,
        ignored: true,
        failure_class: classified.failureClass,
      },
      status,
    );
  }

  return c.json(
    {
      error: {
        code: `provider_webhook_${classified.failureClass.replaceAll("-", "_")}`,
        message:
          classified.failureClass === "handler-failure" ? "Provider webhook handler failed." : classified.message,
        failure_class: classified.failureClass,
        retryable: classified.retryable,
      },
    },
    status,
  );
}

function errorCode(error: unknown) {
  return error instanceof Error && "code" in error && typeof error.code === "string" && error.code.trim()
    ? error.code
    : "validation_failed";
}

/** The refusal a read states on purpose. Any other failure is thrown on, so its own text never reaches the caller. */
function statedRefusal(error: unknown) {
  if (!(error instanceof PaymentsDomainError)) throw error;
  return error;
}

/**
 * Why a payment was not started, when that was refused on purpose. Another context's refusal is known by its name.
 * A provider that failed gets our own words, because its text is not written for the caller. Any other failure is
 * thrown on, so the shared handler logs it and its own text never reaches the caller.
 */
function startRefusal(error: unknown) {
  if (isProviderFailure(error)) {
    console.error("A payment could not be started at the provider:", loggableProviderFailure(error));
    return {
      code: "validation_failed",
      message: t("payments.features.payments.api.route.payment.not.started"),
    };
  }
  if (
    error instanceof PaymentsDomainError ||
    error instanceof DeferredPaymentNotSent ||
    error instanceof ProviderWriteRefused ||
    (isDomainError(error) && !isUnhandledVariant(error))
  )
    return { code: errorCode(error), message: error.message };
  throw error;
}

/**
 * Reads a saved payment method command body. The form carries the loader's `accountId`; a
 * mismatch with the acting account is `account_changed` before any read or write.
 */
async function readSavedCheckoutInstrumentCommand(c: Context<PaymentsApiEnv>, accountId: string) {
  const body = await c.req.json<unknown>().catch(() => ({}));
  const fields = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (fields.accountId !== accountId) {
    return {
      response: c.json(
        {
          error: {
            code: "account_changed",
            message: t("payments.features.payments.api.route.saved.payment.method.account.changed"),
          },
        },
        409,
      ),
      fields,
      attemptId: "",
    };
  }
  return { response: null, fields, attemptId: typeof fields.attemptId === "string" ? fields.attemptId : "" };
}

/**
 * Maps a saved payment method command failure. Only a pre-send refusal answers 400, which lets the
 * caller retry with a fresh attempt id; any other failure is the closed unconfirmed outcome, never
 * reported as refused and never echoed or rethrown to the framework error handler.
 */
function savedCheckoutInstrumentCommandFailure(c: Context<PaymentsApiEnv>, error: unknown) {
  const code = errorCode(error);
  if (code === "attempt_conflict") {
    return c.json(
      {
        error: { code, message: t("payments.features.payments.api.route.saved.payment.method.attempt.conflict") },
      },
      409,
    );
  }
  if (
    code !== "attempt_unconfirmed" &&
    (error instanceof PaymentsDomainError || error instanceof ProviderWriteRefused)
  ) {
    return c.json({ error: { code: "validation_failed", message: error.message } }, 400);
  }
  return c.json(
    {
      error: {
        code: "attempt_unconfirmed",
        message: t("payments.features.payments.api.route.saved.payment.method.attempt.unconfirmed"),
      },
    },
    503,
  );
}

function requireEventStoreContext(c: { get(key: "context"): EventStoreContext | null | undefined }) {
  const context = c.get("context");
  if (!context) {
    throw new Error(t("payments.features.payments.api.route.authentication.context.missing"));
  }
  return context;
}

function staleFeeQuoteResponse(c: Context<PaymentsApiEnv>, error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (!message.startsWith("fee_quote_stale:")) {
    return null;
  }
  const quote = JSON.parse(message.slice("fee_quote_stale:".length));
  return c.json(
    {
      error: {
        code: "fee_quote_stale",
        message: t("payments.features.payments.api.route.marketplace.checkout.fee.quote.stale"),
      },
      marketplace_checkout_fee: quote,
    },
    409,
  );
}

function paymentRateLimitResponse(c: Context<PaymentsApiEnv>, error: unknown) {
  if (error instanceof PaymentDeclineLimitUnavailableError) {
    return c.json({ error: { code: error.code, message: error.message } }, 503);
  }
  if (!(error instanceof PaymentsRateLimitExceededError)) {
    return null;
  }
  return c.json(
    {
      error: {
        code: "rate_limited",
        message: error.message,
        surface: error.surface,
        retryAfterSeconds: error.retryAfterSeconds,
      },
    },
    429,
    { "Retry-After": String(error.retryAfterSeconds) },
  );
}

function resolvePublicOrigin(request: Request) {
  return resolvePublicRequestOrigin(request);
}

function readAgenticPayment(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  const token = typeof source.sharedPaymentGrantedToken === "string" ? source.sharedPaymentGrantedToken.trim() : "";
  if (source.kind !== "stripe-shared-payment-token" || !token) {
    return null;
  }
  return {
    kind: "stripe-shared-payment-token" as const,
    sharedPaymentGrantedToken: token,
  };
}

function canStorePaymentMethod(actor: NonNullable<PaymentsApiEnv["Variables"]["actor"]>) {
  return !actor.permissions.includes("guest-checkout.manage");
}

const paymentCreationAccountRateLimiter = createConfiguredInMemoryRateLimiter("payments.payment.create.account", {
  max: 10,
  windowMs: 10 * 60 * 1000,
});

const paymentCreationIpRateLimiter = createConfiguredInMemoryRateLimiter("payments.payment.create.ip", {
  max: 20,
  windowMs: 10 * 60 * 1000,
});

function enforcePaymentCreationLimit(request: Request, accountId: string) {
  const accountDecision = paymentCreationAccountRateLimiter.check(`account:${accountId}`);
  if (accountDecision.limited) {
    return rateLimitExceededJsonResponse("payments.payment.create.account", accountDecision);
  }
  const ipDecision = paymentCreationIpRateLimiter.check(publicClientRequestKey(request));
  if (ipDecision.limited) {
    return rateLimitExceededJsonResponse("payments.payment.create.ip", ipDecision);
  }
  return null;
}

export function preflightPaymentStart(
  c: Parameters<typeof requirePaymentAccess>[0],
  request: Request,
): ReturnType<typeof requirePaymentAccess> {
  const access = requirePaymentAccess(c, "orders.manage", { allowGuestCheckout: true });
  if (access.response) return access;
  const response = enforcePaymentCreationLimit(request, access.actor.accountId);
  return response ? { actor: null, response } : access;
}

type PaymentCreationRateLimitedBody = Readonly<{
  error: Readonly<{ code: "rate_limited"; message: string; surface: string; retryAfterSeconds: number }>;
}>;

/** The handler form of `preflightPaymentStart`, in the same check order, with every refusal a typed reply. */
function paymentStartAccess(c: Context<PaymentsApiEnv>) {
  const access = paymentAccess(c, "orders.manage", { allowGuestCheckout: true });
  if (access.reply) return access;
  const limited = enforcePaymentCreationLimit(c.req.raw, access.actor.accountId);
  return limited
    ? {
        actor: null,
        // The shared rate-limit helper owns this 429 body; naming its shape keeps the route's success type.
        reply: limited as Response & TypedResponse<PaymentCreationRateLimitedBody, 429, "json">,
      }
    : access;
}

type SavedCheckoutInstrumentForApi = Awaited<ReturnType<PaymentServices["listSavedCheckoutInstruments"]>>[number];
type SavedCheckoutSetupSessionForApi = Awaited<ReturnType<PaymentServices["createSavedCheckoutSetupSession"]>>;
type AccountOrderInputForApi = Awaited<ReturnType<PaymentServices["listAccountOrderInputs"]>>[number];

function savedCheckoutSetupSessionSnapshot(
  setup: SavedCheckoutSetupSessionForApi,
  publicConfig?: PaymentProcessorPublicConfig,
) {
  return {
    setup_reference_id: setup.setup_reference_id,
    processor_setup_reference: setup.processor_setup_reference,
    processor_client_secret: setup.processor_client_secret,
    processor_redirect_url: setup.processor_redirect_url,
    processor_status: setup.processor_status,
    ...(publicConfig?.publishableKey ? { processor_publishable_key: publicConfig.publishableKey } : {}),
  };
}

/** What a buyer reads about an order they are paying for. The seller's fees, terms and payout are not theirs. */
function accountOrderInputSnapshot(order: AccountOrderInputForApi) {
  return {
    order_id: order.order_id,
    buyer_account_id: order.buyer_account_id,
    buyer_email: order.buyer_email,
    shipping_destination_snapshot: order.shipping_destination_snapshot,
    seller_account_id: order.seller_account_id,
    sales_tax_amount: order.sales_tax_amount,
    total_amount: order.total_amount,
    marketplace_checkout_fee_amount: order.marketplace_checkout_fee_amount,
    shipping_overage_amount: order.shipping_overage_amount,
    status: order.status,
    listing_evidence: order.listing_evidence,
  };
}

function savedCheckoutInstrumentSnapshot(
  instrument: SavedCheckoutInstrumentForApi,
  options: Readonly<{ includeManagementFields?: boolean }> = {},
) {
  const snapshot = {
    instrument_id: instrument.instrument_id,
    account_id: instrument.account_id,
    payment_method_category: instrument.payment_method_category,
    provider: instrument.provider,
    display_label: instrument.display_label,
    confirmation_experience: instrument.confirmation_experience,
    readiness: instrument.readiness,
    is_default: instrument.is_default,
    created_at: instrument.created_at,
    updated_at: instrument.updated_at,
  };

  if (!options.includeManagementFields) {
    return snapshot;
  }

  return {
    ...snapshot,
    allow_redisplay: instrument.allow_redisplay,
    consent_id: instrument.consent_id,
    removed_at: instrument.removed_at,
  };
}

export function createAccountPaymentRoutes(services: PaymentServices, publicConfig?: PaymentProcessorPublicConfig) {
  return new Hono<PaymentsApiEnv>()
    .post(
      "/payments",
      jsonInput<CreateAccountPaymentRequest>()(async (c) => {
        const access = paymentStartAccess(c);
        if (access.reply) {
          return access.reply;
        }

        const context = c.get("context");
        if (!context) {
          return c.json(
            {
              error: {
                code: "authentication_required",
                message: t("payments.features.payments.api.route.authentication.context.missing"),
              },
            },
            401,
          );
        }

        const body = await c.req.json();
        const sourceContext =
          body.sourceContext === null || body.sourceContext === undefined ? null : String(body.sourceContext);
        const sourceReferenceId =
          body.sourceReferenceId === null || body.sourceReferenceId === undefined
            ? null
            : String(body.sourceReferenceId);

        try {
          const payment = await services.createAccountPayment(
            {
              accountId: access.actor.accountId as AccountId,
              isGuestCheckout: access.actor.permissions.includes("guest-checkout.manage"),
              orderIds: Array.isArray(body.orderIds) ? body.orderIds.map(String) : [],
              currencyCode: String(body.currencyCode ?? "usd"),
              requestedBalanceCreditAmount: normalizeRequestedBalanceCreditAmount(body.requestedBalanceCreditAmount),
              paymentMethodCategory:
                body.paymentMethodCategory === null || body.paymentMethodCategory === undefined
                  ? null
                  : String(body.paymentMethodCategory),
              marketplaceCheckoutFeeQuoteFingerprint:
                body.marketplaceCheckoutFeeQuoteFingerprint === null ||
                body.marketplaceCheckoutFeeQuoteFingerprint === undefined
                  ? null
                  : String(body.marketplaceCheckoutFeeQuoteFingerprint),
              ...(body.confirmationTokenId == null ? {} : { confirmationTokenId: String(body.confirmationTokenId) }),
              savedCheckoutInstrumentId:
                body.savedCheckoutInstrumentId === null || body.savedCheckoutInstrumentId === undefined
                  ? null
                  : String(body.savedCheckoutInstrumentId),
              savePaymentMethodForFuture: canStorePaymentMethod(access.actor)
                ? Boolean(body.savePaymentMethodForFuture)
                : false,
              returnUrlBase: resolvePublicOrigin(c.req.raw),
              returnUrlPath:
                body.returnUrlPath === null || body.returnUrlPath === undefined ? null : String(body.returnUrlPath),
              clientRiskContext: {
                ipAddress: resolveClientAddress(c.req.raw),
                userAgent: c.req.header("user-agent") ?? null,
              },
              ...(readAgenticPayment(body.agenticPayment)
                ? { agenticPayment: readAgenticPayment(body.agenticPayment) }
                : {}),
              ...(sourceContext && sourceReferenceId ? { sourceContext, sourceReferenceId } : {}),
            },
            context,
          );

          return c.json(startedPayment(payment), 201);
        } catch (error) {
          const rateLimited = paymentRateLimitResponse(c, error);
          if (rateLimited) {
            return rateLimited;
          }
          const stale = staleFeeQuoteResponse(c, error);
          if (stale) {
            return stale;
          }
          const unexpected =
            !(error instanceof PaymentsDomainError) &&
            !(error instanceof DeferredPaymentNotSent) &&
            !(error instanceof ProviderWriteRefused);
          if (errorCode(error) === "payment_start_ambiguous" || (body.confirmationTokenId != null && unexpected)) {
            // The buyer is told only that the payment may be under way, so the cause is kept here.
            if (unexpected)
              console.error(
                "Payment start failed without an answer:",
                isProviderFailure(error) ? loggableProviderFailure(error) : error,
              );
            return c.json(
              {
                error: {
                  code: "payment_start_ambiguous",
                  message: t("payments.routes.marketplace.accountPayment.payment.in.progress"),
                },
              },
              409,
            );
          }
          const { code, message } = startRefusal(error);
          return c.json(
            { error: { code, message } },
            code === "payment_creation_in_progress" || code === "payment_creation_rejected" ? 409 : 400,
          );
        }
      }),
    )
    .get("/checkout/status", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      try {
        const orderIds =
          c.req.queries("orderId") ??
          c.req
            .query("orderIds")
            ?.split(",")
            .map((value) => value.trim()) ??
          [];
        const status = await services.getCheckoutStatus({
          accountId: access.actor.accountId as AccountId,
          buyerUserId: access.actor.userId,
          orderIds: orderIds.filter(Boolean) as OrderId[],
          currencyCode: c.req.query("currencyCode") ?? "usd",
          requestedBalanceCreditAmount: c.req.query("requestedBalanceCreditAmount") ?? null,
          paymentMethodCategory: c.req.query("paymentMethodCategory") ?? null,
        });

        return c.json(status);
      } catch (error) {
        const { code, message } = statedRefusal(error);
        return c.json({ error: { code, message } }, 400);
      }
    })
    .get("/order-inputs", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      try {
        const orderIds =
          c.req.queries("orderId") ??
          c.req
            .query("orderIds")
            ?.split(",")
            .map((value) => value.trim()) ??
          [];
        const orders = await services.listAccountOrderInputs({
          accountId: access.actor.accountId as AccountId,
          orderIds: orderIds.filter(Boolean) as OrderId[],
        });

        return c.json({ orders: orders.map(accountOrderInputSnapshot) });
      } catch (error) {
        const { code, message } = statedRefusal(error);
        return c.json({ error: { code, message } }, 404);
      }
    })
    .get("/checkout/preview-status", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      try {
        const status = await services.previewCheckoutStatus({
          accountId: access.actor.accountId as AccountId,
          buyerUserId: access.actor.userId,
          amount: String(c.req.query("amount") ?? "0.00"),
          currencyCode: c.req.query("currencyCode") ?? "usd",
          requestedBalanceCreditAmount: c.req.query("requestedBalanceCreditAmount") ?? null,
          paymentMethodCategory: c.req.query("paymentMethodCategory") ?? null,
        });

        return c.json(status);
      } catch (error) {
        const { code, message } = statedRefusal(error);
        return c.json({ error: { code, message } }, 400);
      }
    })
    .get("/checkout/saved-instruments", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      const instruments = await services.listSavedCheckoutInstruments(access.actor.accountId as AccountId);

      return c.json({
        items: instruments
          .filter(
            (instrument) =>
              instrument.readiness === "ready" &&
              Boolean(instrument.provider_customer_reference?.trim()) &&
              Boolean(instrument.provider_reference?.trim()),
          )
          .map((instrument) => savedCheckoutInstrumentSnapshot(instrument)),
      });
    })
    .get("/payment-methods", async (c) => {
      const access = paymentAccess(c, "orders.view");
      if (access.reply) {
        return access.reply;
      }

      const instruments = await services.listSavedCheckoutInstruments(access.actor.accountId as AccountId);
      return c.json({
        items: instruments.map((instrument) =>
          savedCheckoutInstrumentSnapshot(instrument, { includeManagementFields: true }),
        ),
      });
    })
    .post(
      "/payment-methods/setup-sessions",
      jsonInput<CreateSavedPaymentSetupSessionRequest>()(async (c) => {
        const access = paymentAccess(c, "orders.manage");
        if (access.reply) {
          return access.reply;
        }
        const command = await readSavedCheckoutInstrumentCommand(c, access.actor.accountId);
        if (command.response) {
          return command.response;
        }
        try {
          const setup = await services.createSavedCheckoutSetupSession(
            {
              accountId: access.actor.accountId as AccountId,
              attemptId: command.attemptId,
              agentGrantId: access.actor.agentGrant?.grantId ?? null,
              returnUrlBase: resolvePublicOrigin(c.req.raw),
              returnUrlPath:
                command.fields.returnUrlPath === null || command.fields.returnUrlPath === undefined
                  ? "/account/payment-methods"
                  : String(command.fields.returnUrlPath),
              // The authenticated account page always uses the embedded SetupIntent
              // surface. Hosted setup remains available through the agent URL-
              // elicitation MCP tool, which calls the runtime directly.
              uiMode: "embedded",
            },
            requireEventStoreContext(c),
          );
          return c.json(savedCheckoutSetupSessionSnapshot(setup, publicConfig), 201);
        } catch (error) {
          return savedCheckoutInstrumentCommandFailure(c, error);
        }
      }),
    )
    .post("/payment-methods/setup-sessions/:processorSetupReference/reconcile", async (c) => {
      const access = paymentAccess(c, "orders.manage");
      if (access.reply) {
        return access.reply;
      }
      try {
        const instrument = await services.reconcileSavedCheckoutSetupSession(
          {
            accountId: access.actor.accountId as AccountId,
            setupReference: c.req.param("processorSetupReference"),
          },
          requireEventStoreContext(c),
        );
        return c.json({
          instrument: instrument
            ? savedCheckoutInstrumentSnapshot(instrument, { includeManagementFields: true })
            : null,
        });
      } catch (error) {
        if (isProviderFailure(error)) {
          console.error("A card setup could not be confirmed at the provider:", loggableProviderFailure(error));
          return c.json({ error: { code: "validation_failed", message: SETUP_NOT_CONFIRMED } }, 400);
        }
        return c.json({ error: { code: "validation_failed", message: startRefusal(error).message } }, 400);
      }
    })
    .post(
      "/payment-methods/:instrumentId/default",
      jsonInput<SavedPaymentMethodAttempt, "/payment-methods/:instrumentId/default">()(async (c) => {
        const access = paymentAccess(c, "orders.manage");
        if (access.reply) {
          return access.reply;
        }
        const command = await readSavedCheckoutInstrumentCommand(c, access.actor.accountId);
        if (command.response) {
          return command.response;
        }
        let instrument: Awaited<ReturnType<PaymentServices["setSavedCheckoutInstrumentDefault"]>>;
        try {
          instrument = await services.setSavedCheckoutInstrumentDefault(
            {
              accountId: access.actor.accountId as AccountId,
              instrumentId: c.req.param("instrumentId"),
              attemptId: command.attemptId,
              agentGrantId: access.actor.agentGrant?.grantId ?? null,
            },
            requireEventStoreContext(c),
          );
        } catch (error) {
          return savedCheckoutInstrumentCommandFailure(c, error);
        }
        if (!instrument) {
          return c.json(
            {
              error: {
                code: "not_found",
                message: t("payments.features.payments.api.route.saved.payment.method.not.found"),
              },
            },
            404,
          );
        }
        return c.json(savedCheckoutInstrumentSnapshot(instrument, { includeManagementFields: true }));
      }),
    )
    .post(
      "/payment-methods/:instrumentId/remove",
      jsonInput<SavedPaymentMethodAttempt, "/payment-methods/:instrumentId/remove">()(async (c) => {
        const access = paymentAccess(c, "orders.manage");
        if (access.reply) {
          return access.reply;
        }
        const command = await readSavedCheckoutInstrumentCommand(c, access.actor.accountId);
        if (command.response) {
          return command.response;
        }
        let instrument: Awaited<ReturnType<PaymentServices["removeSavedCheckoutInstrument"]>>;
        try {
          instrument = await services.removeSavedCheckoutInstrument(
            {
              accountId: access.actor.accountId as AccountId,
              instrumentId: c.req.param("instrumentId"),
              attemptId: command.attemptId,
              agentGrantId: access.actor.agentGrant?.grantId ?? null,
            },
            requireEventStoreContext(c),
          );
        } catch (error) {
          return savedCheckoutInstrumentCommandFailure(c, error);
        }
        if (!instrument) {
          return c.json(
            {
              error: {
                code: "not_found",
                message: t("payments.features.payments.api.route.saved.payment.method.not.found.2"),
              },
            },
            404,
          );
        }
        return c.json(savedCheckoutInstrumentSnapshot(instrument, { includeManagementFields: true }));
      }),
    )
    .post("/payment-methods/reconcile", async (c) => {
      const access = paymentAccess(c, "orders.manage");
      if (access.reply) {
        return access.reply;
      }
      const accountId = access.actor.accountId as AccountId;
      const result = await services.reconcileSavedCheckoutInstruments(
        {
          accountId,
        },
        requireEventStoreContext(c),
      );
      const instruments = await services.listSavedCheckoutInstruments(accountId);
      return c.json({
        ...result,
        items: instruments.map((instrument) =>
          savedCheckoutInstrumentSnapshot(instrument, { includeManagementFields: true }),
        ),
      });
    })
    .get("/marketplace-checkout-fee-policy", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      return c.json(await services.getMarketplaceCheckoutFeePolicy());
    })
    .post(
      "/checkout/recover",
      jsonInput<CreateAccountPaymentRequest>()(async (c) => {
        const access = paymentStartAccess(c);
        if (access.reply) {
          return access.reply;
        }

        const context = c.get("context");
        if (!context) {
          return c.json(
            {
              error: {
                code: "authentication_required",
                message: t("payments.features.payments.api.route.authentication.context.missing.2"),
              },
            },
            401,
          );
        }

        const body = await c.req.json();
        try {
          const payment = await services.recoverCheckoutPayment(
            {
              accountId: access.actor.accountId as AccountId,
              isGuestCheckout: access.actor.permissions.includes("guest-checkout.manage"),
              orderIds: Array.isArray(body.orderIds) ? body.orderIds.map(String) : [],
              currencyCode: String(body.currencyCode ?? "usd"),
              requestedBalanceCreditAmount: normalizeRequestedBalanceCreditAmount(body.requestedBalanceCreditAmount),
              paymentMethodCategory:
                body.paymentMethodCategory === null || body.paymentMethodCategory === undefined
                  ? null
                  : String(body.paymentMethodCategory),
              marketplaceCheckoutFeeQuoteFingerprint:
                body.marketplaceCheckoutFeeQuoteFingerprint === null ||
                body.marketplaceCheckoutFeeQuoteFingerprint === undefined
                  ? null
                  : String(body.marketplaceCheckoutFeeQuoteFingerprint),
              savedCheckoutInstrumentId:
                body.savedCheckoutInstrumentId === null || body.savedCheckoutInstrumentId === undefined
                  ? null
                  : String(body.savedCheckoutInstrumentId),
              savePaymentMethodForFuture: canStorePaymentMethod(access.actor)
                ? Boolean(body.savePaymentMethodForFuture)
                : false,
              returnUrlBase: resolvePublicOrigin(c.req.raw),
              returnUrlPath:
                body.returnUrlPath === null || body.returnUrlPath === undefined ? null : String(body.returnUrlPath),
              clientRiskContext: {
                ipAddress: resolveClientAddress(c.req.raw),
                userAgent: c.req.header("user-agent") ?? null,
              },
              ...(readAgenticPayment(body.agenticPayment)
                ? { agenticPayment: readAgenticPayment(body.agenticPayment) }
                : {}),
            },
            context,
          );

          return c.json(buyerPayment(payment), 201);
        } catch (error) {
          const rateLimited = paymentRateLimitResponse(c, error);
          if (rateLimited) {
            return rateLimited;
          }
          const stale = staleFeeQuoteResponse(c, error);
          if (stale) {
            return stale;
          }
          const { code, message } = startRefusal(error);
          return c.json(
            { error: { code, message } },
            code === "payment_creation_in_progress" || code === "payment_creation_rejected" ? 409 : 400,
          );
        }
      }),
    )
    .get("/checkout/recovery", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      try {
        const orderIds =
          c.req.queries("orderId") ??
          c.req
            .query("orderIds")
            ?.split(",")
            .map((value) => value.trim()) ??
          [];
        const recovery = await services.getCheckoutRecoveryOptions({
          accountId: access.actor.accountId as AccountId,
          buyerUserId: access.actor.userId,
          orderIds: orderIds.filter(Boolean) as OrderId[],
          currencyCode: c.req.query("currencyCode") ?? "usd",
          requestedBalanceCreditAmount: c.req.query("requestedBalanceCreditAmount") ?? null,
          paymentMethodCategory: c.req.query("paymentMethodCategory") ?? null,
        });

        return c.json(recovery);
      } catch (error) {
        return c.json({ error: { code: "validation_failed", message: statedRefusal(error).message } }, 400);
      }
    })
    .get("/checkout/payment-start/:sessionId", async (c) => {
      const access = paymentAccess(c, "orders.view", { allowGuestCheckout: true });
      if (access.reply) return access.reply;
      return c.json(
        await services.getCheckoutPaymentStart(c.req.param("sessionId"), access.actor.accountId as AccountId),
      );
    })
    .get("/payments/:id", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      const id = c.req.param("id");
      const payment =
        c.req.query("readProcessorStatus") === "1"
          ? await services.getAccountPayment(id, access.actor.accountId, true)
          : await services.getAccountPayment(id, access.actor.accountId);
      if (!payment) {
        return c.json(
          { error: { code: "not_found", message: t("payments.features.payments.api.route.payment.not.found") } },
          404,
        );
      }

      return c.json(payment);
    })
    .get("/payments/:id/timeline", async (c) => {
      const access = paymentAccess(c, "orders.view", {
        allowGuestCheckout: true,
      });
      if (access.reply) {
        return access.reply;
      }

      const timeline = await services.getPaymentMoneyTimeline({
        paymentId: c.req.param("id"),
        accountId: access.actor.accountId,
      });
      if (!timeline) {
        return c.json(
          { error: { code: "not_found", message: t("payments.features.payments.api.route.payment.not.found.2") } },
          404,
        );
      }

      return c.json(timeline);
    });
}

/**
 * The read-only payment provider mode observation. It reports the locally loaded platform
 * configuration and is never the payment provider's own opinion: the handler performs no provider
 * call, reads no storage, and derives nothing beyond the one request-time instant it stamps.
 *
 * A missing or malformed observation fails closed with a bounded server error rather than defaulting
 * to any mode, gateway kind or deployment environment.
 */
export function createPaymentProviderModeRoutes(observation: ProviderModeObservation | undefined) {
  return new Hono<PaymentsApiEnv>().get("/payment-provider-mode", (c) => {
    const observed = parseProviderModeObservation(observation);
    if (!observed) {
      return c.json(
        {
          error: {
            code: "payment_provider_mode_observation_unavailable",
            message: t("payments.features.payments.api.route.request.failed"),
          },
        },
        500,
      );
    }

    return c.json({ ...observed, observedAt: new Date(Date.now()).toISOString() });
  });
}

export function createPaymentProcessorWebhookRoutes(services: PaymentServices) {
  const app = new Hono();

  app.post("/webhooks", async (c) => {
    try {
      const rawBody = await c.req.raw.text();
      const signatureHeader = c.req.header("Stripe-Signature") ?? null;
      const result = await services.processWebhook(
        {
          rawBody,
          signatureHeader,
        },
        {
          tenantId: "tnt_identity" as TenantId,
          audit: {
            performedByUserId: "usr_identity_system" as UserId,
            forAccountId: "acc_identity_system" as AccountId,
          },
        } as EventStoreContext,
      );

      return c.json(result, 200);
    } catch (error) {
      return providerWebhookFailureResponse(c, error);
    }
  });

  return app;
}
