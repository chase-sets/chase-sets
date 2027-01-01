import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { resolveMarketplacePageOrigin } from "@chase-sets/platform-runtime/http";
import {
  ensureMcpActorAccount,
  readMcpStringArgument,
  readMcpTypedIdArgument,
  type McpResourceHandler,
  type McpToolHandler,
  type McpToolHandlerInput,
} from "@chase-sets/platform-runtime/mcp";
import { isProviderFailure } from "@chase-sets/platform-runtime/provider-failure";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { PaymentServices } from "./runtime";
import { SETUP_NOT_CONFIRMED } from "./setup-confirmation";

export type PaymentMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
  resourceHandlers: Readonly<Record<string, McpResourceHandler>>;
}>;

/**
 * Permission that gates the stored-payment-method rail. Card setup exists only to make
 * in-chat checkout completion possible, so it shares the `dev.ucp.shopping.checkout:manage` scope's permission
 * rather than introducing a parallel one.
 */
const PAYMENT_METHOD_SETUP_PERMISSION = "orders.manage";

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readMcpStringArgument(args, key);
  if (!value) {
    throw new Error(`${key} is required.`);
  }

  return value;
}

function rejectDryRun(args: Readonly<Record<string, unknown>>) {
  if (args.dryRun === true) {
    throw new Error("dryRun is not supported for payment method setup MCP writes yet.");
  }
}

function requirePermission(actor: Readonly<{ permissions: readonly string[] }>, permission: string) {
  if (!actor.permissions.includes(permission)) {
    throw new Error(`Missing required permission: ${permission}.`);
  }
}

/**
 * Parse an agent-supplied return URL, enforcing the HTTPS-only boundary. A payment-method setup
 * hop must never bounce the buyer through a plaintext origin.
 */
function readHttpsUrl(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readRequiredString(args, key);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} must be an absolute HTTPS URL.`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${key} must be an absolute HTTPS URL.`);
  }

  return url;
}

/**
 * Guarantee the processor handed back a hosted setup page (not an embedded client secret) and that
 * the page is HTTPS. This keeps the rail hosted-only: a card number never transits chat, and a
 * client secret never leaves the server.
 */
function requireHostedSetupUrl(redirectUrl: string | null) {
  if (!redirectUrl) {
    throw new Error("A hosted payment-method setup URL is not available for this account.");
  }
  let url: URL;
  try {
    url = new URL(redirectUrl);
  } catch {
    throw new Error("A hosted payment-method setup URL is not available for this account.");
  }
  if (url.protocol !== "https:") {
    throw new Error("A hosted payment-method setup URL is not available for this account.");
  }

  return url.toString();
}

/** Stripe keeps an unused setup page open for 24 hours. The last hour is left out, so whoever gets the link can finish. */
const HOSTED_SETUP_OPEN_MS = 23 * 60 * 60 * 1000;

/** A repeat finds the page of the first call. It may have been used, or closed, since. */
function requireOpenSetupPage(session: Readonly<{ processor_status: string; created_at: string | Date }>) {
  const isOver = session.processor_status === "complete" || session.processor_status === "expired";
  if (isOver || Date.now() - new Date(session.created_at).getTime() >= HOSTED_SETUP_OPEN_MS) {
    throw new Error(
      "This card setup page was already used or has expired. Confirm the setup to see whether the card was saved, or start another one with a new idempotency key.",
    );
  }
}

function paymentUriParts(uri: string): Readonly<{ accountId: string; paymentId: string }> | null {
  const match = /^chase-sets:\/\/payments\/([^/]+)\/payments\/([^/]+)$/.exec(uri);
  if (!match) {
    return null;
  }

  return {
    accountId: decodeURIComponent(match[1] ?? ""),
    paymentId: decodeURIComponent(match[2] ?? ""),
  };
}

/** The payment's page, where its signed-in buyer pays or finishes what the bank asks for. */
function paymentPageUrl(request: Request, paymentId: string) {
  return `${resolveMarketplacePageOrigin(request)}/account/payments/${encodeURIComponent(paymentId)}`;
}

async function readPayment(
  services: Pick<PaymentServices, "getAccountPayment" | "getPaymentMoneyTimeline">,
  accountId: string,
  paymentId: string,
  actor: Parameters<typeof ensureMcpActorAccount>[0],
  request: Request,
) {
  const scopedActor = ensureMcpActorAccount(actor, accountId);
  requirePermission(scopedActor, "orders.view");
  const payment = await services.getAccountPayment(paymentId, scopedActor.accountId);
  if (!payment) {
    throw new Error("Payment not found.");
  }
  const timeline = await services.getPaymentMoneyTimeline({ paymentId, accountId: scopedActor.accountId });

  return {
    accountId: scopedActor.accountId,
    payment:
      payment.status === "pending-confirmation"
        ? { ...payment, payment_page_url: paymentPageUrl(request, payment.payment_id) }
        : payment,
    moneyTimeline: timeline,
    status: {
      paymentStatus: payment.status,
      processorStatus: payment.processor_status,
      refundedAmount: payment.refunded_amount,
      refundedAt: payment.refunded_at,
      disputedAt: payment.disputed_at,
      failureCode: payment.failure_code,
      failureMessage: payment.failure_message,
    },
  };
}

import {
  admitGovernedSetupInput,
  GOVERNED_RETURN_ORIGIN,
  GOVERNED_SETUP_PATH,
  type ProviderWriteCorrelation,
  type ProviderWriteWindow,
} from "@chase-sets/evidence-window-provider-write";

export function createPaymentMcpHandlers(
  services: Pick<
    PaymentServices,
    | "getAccountPayment"
    | "getPaymentMoneyTimeline"
    | "createSavedCheckoutSetupSession"
    | "reconcileSavedCheckoutSetupSession"
  >,
  evidenceWindowCorrelation?: ProviderWriteCorrelation,
): PaymentMcpHandlers {
  const runPaymentMethodSetup = async (
    { actor, arguments: args }: McpToolHandlerInput,
    window: ProviderWriteWindow | null | undefined,
  ) => {
    const scopedActor = ensureMcpActorAccount(actor, readRequiredString(args, "accountId"));
    requirePermission(scopedActor, PAYMENT_METHOD_SETUP_PERMISSION);
    if (window)
      admitGovernedSetupInput({
        returnUrlBase: GOVERNED_RETURN_ORIGIN,
        returnUrlPath: GOVERNED_SETUP_PATH,
        rawReturnUrl: typeof args.returnUrl === "string" ? args.returnUrl : "",
      });
    const returnUrl = readHttpsUrl(args, "returnUrl");
    // The platform admits only a canonical UUIDv4 owner key; it is this call's Saved Checkout
    // Instrument Attempt id, so a post-crash replay returns the first session instead of a second.
    const session = await services.createSavedCheckoutSetupSession(
      {
        accountId: scopedActor.accountId as AccountId,
        attemptId: readRequiredString(args, "idempotencyKey"),
        ...(evidenceWindowCorrelation ? { evidenceWindow: window ?? null } : {}),
        returnUrlBase: `${returnUrl.protocol}//${returnUrl.host}`,
        returnUrlPath: `${returnUrl.pathname}${returnUrl.search}`,
        agentGrantId: scopedActor.agentGrant?.grantId ?? null,
      },
      createActorEventStoreContext(scopedActor),
    );

    requireOpenSetupPage(session);

    // Return only the hosted page URL. The processor client secret stays server-side and is never
    // echoed into a tool result or audit log.
    return {
      accountId: scopedActor.accountId,
      id: session.setup_reference_id,
      setupReferenceId: session.setup_reference_id,
      status: session.processor_status,
      url: requireHostedSetupUrl(session.processor_redirect_url),
      consentText: session.consent_text,
    };
  };

  // Refuse at admission, not in the run body: the platform audits a failure only after admit
  // returns, so a true dry run must leave no attempt, lease or provider work.
  async function admitPaymentMethodSetup(input: McpToolHandlerInput): Promise<McpToolHandler> {
    rejectDryRun(input.arguments);
    const window = await evidenceWindowCorrelation?.currentOpenWindow();
    if (window)
      admitGovernedSetupInput({
        returnUrlBase: GOVERNED_RETURN_ORIGIN,
        returnUrlPath: GOVERNED_SETUP_PATH,
        rawReturnUrl: typeof input.arguments.returnUrl === "string" ? input.arguments.returnUrl : "",
      });
    return (admittedInput) => runPaymentMethodSetup(admittedInput, window);
  }
  const startPaymentMethodSetup: McpToolHandler = Object.assign(
    async (input: McpToolHandlerInput) => (await admitPaymentMethodSetup(input))(input),
    { admit: admitPaymentMethodSetup },
  );

  const confirmPaymentMethodSetup: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = ensureMcpActorAccount(actor, readRequiredString(args, "accountId"));
    requirePermission(scopedActor, PAYMENT_METHOD_SETUP_PERMISSION);
    // Idempotent provider-state reconcile: safe to poll until the buyer finishes the hosted hop.
    const setupReference = readRequiredString(args, "setupReferenceId");
    const instrument = await services
      .reconcileSavedCheckoutSetupSession(
        { accountId: scopedActor.accountId as AccountId, setupReference },
        createActorEventStoreContext(scopedActor),
      )
      .catch((error: unknown) => {
        if (!isProviderFailure(error)) throw error;
        throw new Error(SETUP_NOT_CONFIRMED, { cause: error });
      });

    if (!instrument) {
      return {
        accountId: scopedActor.accountId,
        setupReferenceId: readRequiredString(args, "setupReferenceId"),
        attached: false,
        status: "pending",
        paymentMethod: null,
      };
    }

    // Expose only display-safe facts. The fingerprint and the provider's reference as a field of its own stay out.
    // The instrument id is made from that reference (sci_pm_...): it is no secret, and nothing can be charged with it
    // without our provider key.
    return {
      accountId: scopedActor.accountId,
      setupReferenceId: readRequiredString(args, "setupReferenceId"),
      attached: instrument.readiness === "ready",
      status: instrument.readiness === "ready" ? "attached" : "pending",
      paymentMethod: {
        instrumentId: instrument.instrument_id,
        displayLabel: instrument.display_label,
        paymentMethodCategory: instrument.payment_method_category,
        isDefault: instrument.is_default,
        readiness: instrument.readiness,
      },
    };
  };

  const getPayment: McpToolHandler = ({ actor, arguments: args, request }) =>
    readPayment(
      services,
      readRequiredString(args, "accountId"),
      readMcpTypedIdArgument(args, "paymentId", "pay"),
      actor,
      request,
    );

  const getRefundStatus: McpToolHandler = async ({ actor, arguments: args, request }) => {
    const result = await readPayment(
      services,
      readRequiredString(args, "accountId"),
      readMcpTypedIdArgument(args, "paymentId", "pay"),
      actor,
      request,
    );

    return {
      accountId: result.accountId,
      paymentId: result.payment.payment_id,
      orderIds: result.payment.order_ids,
      status: result.status,
      orderRefundCaps: result.payment.order_refund_caps,
      orderRefundedAmounts: result.payment.order_refunded_amounts,
      moneyTimeline: result.moneyTimeline,
    };
  };

  const readPaymentResource: McpResourceHandler = ({ actor, uri, request }) => {
    const parts = paymentUriParts(uri);
    if (!parts) {
      throw new Error("Unsupported payments payment resource URI.");
    }

    return readPayment(services, parts.accountId, parts.paymentId, actor, request);
  };

  return {
    toolHandlers: {
      "payments.start-payment-method-setup": startPaymentMethodSetup,
      "payments.confirm-payment-method-setup": confirmPaymentMethodSetup,
      "payments.get-payment": getPayment,
      "payments.get-refund-status": getRefundStatus,
    },
    resourceHandlers: {
      "chase-sets://payments/{accountId}/payments/{paymentId}": readPaymentResource,
    },
  };
}
