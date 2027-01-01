import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { GOVERNED_RETURN_ORIGIN, requireProviderWrite } from "@chase-sets/evidence-window-provider-write";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ProviderWebhookTelemetryEvent } from "@chase-sets/http/provider-errors";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import {
  createEvidenceWindowCorrelation,
  createPostgresEvidenceWindowRegistration,
  createPostgresEvidenceWindowProviderWrite,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, OrderId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { module as settlementModule } from "../../settlement/index";
import { createSettlementWalletSpendHoldPort } from "../../settlement/features/wallets/api/balance-credit-hold-port";
import { createSettlementBalanceCreditResolver } from "../../settlement/features/wallets/api/balance-credit-resolver";
import { buildWalletProjectionHandlers } from "../../settlement/features/wallets/read-model/projection";
import { buildSettlementPaymentInputProjectionHandlers } from "../../settlement/features/wallets/integrations/payment-source/payment-source-projection";
import type { CheckoutApiEnv } from "../../checkout/api";
import { createAccountCheckoutSessionRoutes } from "../../checkout/features/sessions/api/route";
import type { CheckoutSessionServices } from "../../checkout/features/sessions/api/runtime";
import type { CheckoutSessionRow } from "../../checkout/features/sessions/read-model/queries";
import { PaymentsApiError } from "../client";
import { module as paymentsModule } from "../index";
import {
  claimPaymentCreations,
  recordRevokedAgentGrant,
  upsertSavedCheckoutInstrument,
} from "../features/payments/read-model/queries";
import { buildPaymentProjectionHandlers } from "../features/payments/read-model/projection";
import type { BalanceCreditResolver } from "../features/payments/api/balance-credit-resolver";
import { createPaymentsServices } from "../support/runtime-support/services";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "./test-support/checkout-processing-fee-policy";

const { payThroughPayments } = vi.hoisted(() => ({ payThroughPayments: vi.fn() }));
vi.mock("../../checkout/support/request-support/checkout-confirmation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../checkout/support/request-support/checkout-confirmation")>()),
  createCheckoutPaymentThroughPayments: payThroughPayments,
}));

type StoreName = "payments" | "settlement" | "control";
const accountId = "acc_synthetic_creation" as AccountId;
const orderId = "ord_synthetic_creation" as OrderId;
const source = { sourceContext: "checkout", sourceReferenceId: "chk_synthetic_creation" };
const context: EventStoreContext = {
  tenantId: "tnt_synthetic_creation" as never,
  audit: { performedByUserId: "usr_synthetic_creation" as never, forAccountId: accountId },
};
const created = "payments.payment.creation-recorded.v1";
const attached = "payments.payment.provider-session-attached.v1";
const published = "payments.payment-created";
const rejected = "payments.payment.provider-rejected.v1";
const captured = "payments.payment-captured";
const webhookSecret = "whsec_synthetic_creation";
const windowRetentionSeconds = 3600;
const newCard = { confirmationTokenId: "ctoken_synthetic_original" };
const saved = { savedCheckoutInstrumentId: "sci_synthetic_creation" };
const agentic = {
  agenticPayment: {
    kind: "stripe-shared-payment-token" as const,
    sharedPaymentGrantedToken: "spt_synthetic_creation",
  },
};
const loopbackFetch = globalThis.fetch;
const afterBackstop = () => new Date(Date.now() + 73 * 60 * 60 * 1000).toISOString();
const declined = () =>
  Response.json(
    {
      error: {
        type: "card_error",
        code: "card_declined",
        payment_intent: { id: "pi_syntheticCreation", status: "requires_payment_method" },
      },
    },
    { status: 402 },
  );

function barrier<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

describe("Payment creation recovery over Payments and Settlement stores", () => {
  let snapshots: MultiContextTestSnapshots<StoreName> | undefined;
  let pools: Readonly<Record<StoreName, PgTransactionalPool>>;
  let projectedWallet: number;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL is required for Payment creation recovery DB proof.");
    snapshots = await createMultiContextTestSnapshots(url, "payment_creation_recovery", {
      payments: (pool) => bootstrapContextDatabase(paymentsModule, pool),
      settlement: (pool) => bootstrapContextDatabase(settlementModule, pool),
      control: (pool) => pool.query(platformControlPlaneSchemaSql),
    });
  });

  beforeEach(async () => {
    pools = await snapshots!.restore();
    await pools.payments.query(
      `INSERT INTO payments_order_inputs (
        order_id, buyer_account_id, seller_account_id, total_amount, marketplace_sales_fee_amount,
        marketplace_checkout_fee_amount, seller_net_amount, seller_item_net_amount, seller_payout_amount,
        terms_resolved_at, status, created_at, updated_at
      ) VALUES ($1, $2, 'acc_synthetic_seller', 25, 1, 0, 24, 24, 24, now(), 'pending-payment', now(), now())`,
      [orderId, accountId],
    );
    await wallets().postEntry(
      {
        accountId,
        ledgerEntryId: "led_synthetic_creation_credit" as never,
        kind: "adjustment",
        direction: "credit",
        fundsStatus: "available",
        amount: "50.00",
      },
      context,
    );
    projectedWallet = 0;
    await projectWallet();
  });

  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => snapshots?.close());

  function wallets() {
    return settlementModule.createServices(pools.settlement, {}).wallets;
  }

  function wallet() {
    return createSettlementBalanceCreditResolver(pools.settlement, {
      walletSpendHolds: createSettlementWalletSpendHoldPort(pools.settlement),
      termsAcceptanceResolver: {
        resolveTermsAcceptanceStatus: async () => ({ accepted: true, requiredVersion: "synthetic-wallet-terms" }),
      },
    });
  }

  async function projectWallet() {
    const handlers = buildWalletProjectionHandlers(pools.settlement);
    const events = await walletEvents();
    for (const event of events.slice(projectedWallet)) await handlers[event.eventType]?.(toTransportEvent(event));
    projectedWallet = events.length;
  }

  const walletEvents = () =>
    createPostgresEventStore({ pool: pools.settlement }).readStream({ streamId: `settlement.wallet-${accountId}` });
  const paymentEvents = (id: string) =>
    createPostgresEventStore({ pool: pools.payments }).readStream({ streamId: `payments.payment-${id}` });
  const history = async (id: string) => (await paymentEvents(id)).map((event) => event.eventType);
  const hold = async (id: string) => {
    await projectWallet();
    const { rows } = await pools.settlement.query<{
      status: string;
      placed_at: Date;
      expires_at: Date | null;
      release_reason: string | null;
    }>(
      "SELECT status, placed_at, expires_at, release_reason FROM settlement_wallet_spend_holds WHERE payment_id = $1",
      [id],
    );
    return rows[0] ?? null;
  };
  const original = async () => {
    const { rows } = await pools.payments.query<{ payment_id: PaymentId }>(
      "SELECT payment_id FROM payments_payment_creation_reservations ORDER BY created_at, payment_id LIMIT 1",
    );
    return rows[0]!.payment_id;
  };
  async function expectFundedHold(id: string, amount = "10.00") {
    expect((await paymentEvents(id))[0]?.payload).toMatchObject({ balanceCreditAmount: amount });
    expect(await hold(id)).toMatchObject({ status: "active", expires_at: null, release_reason: null });
  }
  const expireClaim = () =>
    pools.payments.query(
      "UPDATE payments_work_claims SET claim_expires_at = clock_timestamp() - interval '1 second' WHERE work_kind = 'payment-creation'",
    );
  const projectPayment = async (id: string) => {
    const handlers = buildPaymentProjectionHandlers(pools.payments);
    for (const event of await paymentEvents(id)) await handlers[event.eventType]?.(toTransportEvent(event));
  };
  async function deliverCaptureToWallet(id: string) {
    const handlers = buildSettlementPaymentInputProjectionHandlers(pools.settlement, wallets());
    for (const event of await paymentEvents(id)) await handlers[event.eventType]?.(toTransportEvent(event));
  }

  function fixture({
    reply = (request: CreateRequest): Response | Promise<Response> => session(request),
    token = () => Response.json({ payment_method_preview: { type: "card" } }),
    lookup = () => Response.json({ data: [] }),
    listSessions = () => {
      throw new Error("Unexpected Session list");
    },
    readSession = () => {
      throw new Error("Unexpected Session read");
    },
    readIntent = () => {
      throw new Error("Unexpected PaymentIntent read");
    },
    cancelIntent = () => {
      throw new Error("Unexpected PaymentIntent cancellation");
    },
    listEvents = () => {
      throw new Error("Unexpected event list");
    },
    retrySession = () => {
      throw new Error("Unexpected retried Session request");
    },
    loopback,
    balanceCreditResolver = wallet(),
    db = pools.payments,
    correlation = { currentOpenWindow: async () => null } as NonNullable<
      Parameters<typeof createStripePaymentProcessorGateway>[0]["evidenceWindowCorrelation"]
    >,
    journal,
  }: {
    reply?: (request: CreateRequest) => Response | Promise<Response>;
    token?: () => Response | Promise<Response>;
    lookup?: () => Response | Promise<Response>;
    listSessions?: (query: URLSearchParams) => Response | Promise<Response>;
    readSession?: () => Response | Promise<Response>;
    readIntent?: () => Response | Promise<Response>;
    cancelIntent?: () => Response | Promise<Response>;
    listEvents?: () => Response | Promise<Response>;
    retrySession?: (id: string, expire: boolean) => Response | Promise<Response>;
    loopback?: string;
    balanceCreditResolver?: BalanceCreditResolver;
    db?: PgTransactionalPool;
    correlation?: NonNullable<Parameters<typeof createStripePaymentProcessorGateway>[0]["evidenceWindowCorrelation"]>;
    journal?: ReturnType<typeof createPostgresEvidenceWindowProviderWrite>;
  } = {}) {
    const posts: CreateRequest[] = [];
    const signals: ProviderWebhookTelemetryEvent[] = [];
    const apiBaseUrl = loopback ?? "https://stripe.synthetic.test";
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.startsWith(`${apiBaseUrl}/`)) throw new Error("Non-synthetic provider target");
      if (loopback) return loopbackFetch(url, init);
      if (url.endsWith("/customers")) return Response.json({ id: "cus_synthetic_creation" });
      if (url.includes("/confirmation_tokens/")) return token();
      if (url.includes("/payment_intents/search")) return lookup();
      if (init.method === "GET" && url.includes("/checkout/sessions?")) return listSessions(new URL(url).searchParams);
      if (init.method === "GET" && url.endsWith("/checkout/sessions/cs_synthetic_creation")) return readSession();
      if (init.method === "GET" && url.endsWith("/payment_intents/pi_syntheticCreation")) return readIntent();
      if (url.endsWith("/payment_intents/pi_syntheticCreation/cancel")) return cancelIntent();
      if (init.method === "GET" && url.includes("/v1/events?")) return listEvents();
      const retried = /\/checkout\/sessions\/(cs_synthetic_retry_\d+)(\/expire)?$/.exec(url);
      if (retried) return retrySession(retried[1]!, Boolean(retried[2]));
      if (init.method === "GET" && url.endsWith("/charges/ch_synthetic_refunded"))
        return Response.json({ id: "ch_synthetic_refunded", refunded: true, amount_refunded: 15_00 });
      if (init.method !== "POST") throw new Error("Unexpected provider read");
      const body = String(init.body);
      const request = { body, key: new Headers(init.headers).get("Idempotency-Key"), form: new URLSearchParams(body) };
      posts.push(request);
      return reply(request);
    });
    vi.stubGlobal("fetch", fetch);
    const gateway = createStripePaymentProcessorGateway({
      apiBaseUrl,
      secretKey: "sk_synthetic_creation",
      publishableKey: "pk_synthetic_creation",
      webhookSecret,
      evidenceWindowCorrelation: correlation,
      evidenceWindowProviderWrite: journal,
    });
    const mounted = createPaymentsServices(db, {
      processorGateway: gateway,
      balanceCreditResolver,
      evidenceWindowCorrelation: correlation,
      evidenceWindowProviderWrite: journal,
      webhookTelemetry: { record: (signal) => void signals.push(signal) },
      checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(
        quotedCheckoutProcessingFeePolicyValue,
      ),
    });
    const services = mounted.payments;
    async function input(
      requestedBalanceCreditAmount = "10.00",
      paymentMethodCategory: "card" | "bank-account" = "card",
    ) {
      const intent = {
        accountId,
        orderIds: [orderId],
        paymentMethodCategory,
        requestedBalanceCreditAmount,
      };
      const quote = await services.getCheckoutStatus({ ...intent, buyerUserId: "usr_1" });
      expect(quote.wallet_credit.applied_amount).toBe(requestedBalanceCreditAmount);
      return {
        ...intent,
        ...source,
        isGuestCheckout: true,
        returnUrlBase: "https://checkout.synthetic.test",
        marketplaceCheckoutFeeQuoteFingerprint: quote.marketplace_checkout_fee.quote_fingerprint,
      };
    }
    return {
      posts,
      signals,
      fetch,
      services,
      input,
      scan: () => services.scanPaymentsNeedingReconciliation({ limit: 5 }, context),
      lookUpMissedDisputes: (now?: Date) => mounted.recordMissedDisputeReports(context, now),
    };
  }

  type CreateRequest = { body: string; key: string | null; form: URLSearchParams };
  function session(request: CreateRequest, paid = false) {
    return Response.json({
      id: "cs_synthetic_creation",
      object: "checkout.session",
      status: "open",
      payment_status: paid ? "paid" : "unpaid",
      amount_total: Number(request.form.get("line_items[0][price_data][unit_amount]")),
      currency: request.form.get("line_items[0][price_data][currency]"),
      metadata: { payment_id: request.form.get("metadata[payment_id]") },
    });
  }
  function intent(id: string, status = "processing", ref = "pi_syntheticCreation") {
    return {
      id: ref,
      status,
      metadata: { payment_id: id },
      ...(status === "requires_payment_method" ? { last_payment_error: { code: "card_declined" } } : {}),
      ...(status === "requires_action"
        ? { next_action: { type: "redirect_to_url", redirect_to_url: { url: "https://3ds.synthetic.test/challenge" } } }
        : {}),
    };
  }
  const saveInstrument = (paymentMethodCategory: "card" | "bank-account" = "card") =>
    upsertSavedCheckoutInstrument(pools.payments, {
      instrumentId: saved.savedCheckoutInstrumentId,
      accountId,
      provider: "stripe",
      providerCustomerReference: "cus_synthetic_creation",
      providerReference: "pm_synthetic_original",
      consentId: "consent_synthetic_creation",
      agentGrantId: "grant_synthetic_creation",
      displayLabel: "Synthetic saved method",
      paymentMethodCategory,
      confirmationExperience: "off-session-token",
      readiness: "ready",
    });
  function signedCapture(id: string, charge?: string) {
    const at = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_synthetic_capture",
      created: at,
      type: "payment_intent.succeeded",
      data: {
        object: {
          ...intent(id, "succeeded"),
          object: "payment_intent",
          amount: 15_00,
          currency: "usd",
          ...(charge ? { latest_charge: charge } : {}),
        },
      },
    });
    const digest = createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex");
    return { rawBody, signatureHeader: `t=${at},v1=${digest}` };
  }

  function signedDecline(id: string, ref: string) {
    const at = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_synthetic_decline",
      created: at,
      type: "payment_intent.payment_failed",
      data: { object: { ...intent(id, "requires_payment_method", ref), object: "payment_intent" } },
    });
    const digest = createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex");
    return { rawBody, signatureHeader: `t=${at},v1=${digest}` };
  }

  function interceptTransactions(
    matches: (sql: string, params?: readonly unknown[]) => boolean,
    mode: "rollback" | "lost-ack" | "pause-ack",
  ) {
    const reached = barrier();
    const resume = barrier();
    let armed = true;
    const db: PgTransactionalPool = {
      query: pools.payments.query.bind(pools.payments),
      async connect() {
        const client = await pools.payments.connect();
        let selected = false;
        return {
          release: client.release.bind(client),
          async query<Row>(sql: string, params?: readonly unknown[]) {
            if (armed && matches(sql, params)) selected = true;
            if (sql === "COMMIT" && selected && armed) {
              armed = false;
              if (mode === "rollback") throw new Error("synthetic rollback");
              const result = await client.query<Row>(sql, params);
              if (mode === "lost-ack") throw new Error("synthetic lost acknowledgement");
              reached.resolve();
              await resume.promise;
              return result;
            }
            return client.query<Row>(sql, params);
          },
        };
      },
    };
    return { db, reached: reached.promise, resume: resume.resolve };
  }

  it.each(["session", "saved"] as const)(
    "payment-create-unknown-preserves-identity: %s accepted then reply lost",
    async (branch) => {
      if (branch === "saved") await saveInstrument();
      const { input, posts, services, scan } = fixture({
        reply: (request) => {
          if (posts.length === 1) throw new Error("synthetic accepted, reply lost");
          return branch === "saved" ? declined() : session(request);
        },
      });
      const request = { ...(await input()), ...(branch === "saved" ? saved : {}) };
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      expect(posts[0]?.form.get("metadata[payment_id]")).toBe(id);
      expect(await history(id)).toEqual([created]);
      await expectFundedHold(id);
      await projectPayment(id);
      await expect(services.getAccountPayment(id, accountId)).resolves.toMatchObject({
        status: "provider-pending",
        processor_payment_kind: null,
        processor_payment_reference: null,
      });
      const { sourceContext, sourceReferenceId, ...sourceLess } = request;
      for (const retry of [request, sourceLess]) {
        await expect(services.createAccountPayment(retry, context)).rejects.toMatchObject({
          code: "payment_creation_in_progress",
        });
      }
      for (const retry of [
        { ...request, sourceReferenceId: "chk_different" },
        { ...request, paymentMethodCategory: "bank-account" as const },
        { ...request, requestedBalanceCreditAmount: "9.00" },
      ])
        await expect(services.createAccountPayment(retry, context)).rejects.toMatchObject({
          code: "active_payment_exists_for_order_set",
        });
      expect(posts).toHaveLength(1);
      await expireClaim();
      await scan();
      expect(posts).toHaveLength(2);
      expect(posts[1]).toMatchObject({ body: posts[0]!.body, key: posts[0]!.key });
      if (branch === "saved") {
        expect(await history(id)).toEqual([created, rejected]);
        await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
          code: "payment_creation_rejected",
        });
        await projectPayment(id);
        await expect(services.getAccountPayment(id, accountId)).resolves.toMatchObject({
          status: "failed",
          processor_payment_kind: "payment-intent",
          processor_payment_reference: "pi_syntheticCreation",
        });
        expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-failed" });
        await expect(services.createAccountPayment(sourceLess, context)).rejects.toMatchObject({
          code: "payment_creation_rejected",
        });
        expect(posts[2]?.form.get("metadata[payment_id]")).not.toBe(id);
        expect(posts[2]?.key).not.toBe(posts[0]?.key);
      } else {
        expect(await history(id)).toEqual([created, attached, published]);
        await expect(services.createAccountPayment(request, context)).resolves.toMatchObject({ payment_id: id });
        expect(posts).toHaveLength(2);
      }
    },
  );

  it.each(["direct", "governed"] as const)("payment-create-rejection-converges-once: %s", async (mode) => {
    await saveInstrument();
    let options: Parameters<typeof fixture>[0] = {};
    if (mode === "governed") {
      const registry = createPostgresEvidenceWindowRegistration(pools.control);
      const windowId = "a".repeat(32);
      await registry.open({ windowId, retentionSeconds: windowRetentionSeconds });
      const correlation = createEvidenceWindowCorrelation(registry);
      options = { correlation, journal: createPostgresEvidenceWindowProviderWrite(pools.control) };
    }
    const loseOwnerAck = interceptTransactions(
      (sql, params) => sql.includes("event_store_events") && JSON.stringify(params)?.includes(rejected),
      "lost-ack",
    );
    const walletPort = wallet();
    const release = vi.fn(walletPort.releaseSpendHold);
    const { input, posts, services, scan } = fixture({
      ...options,
      db: loseOwnerAck.db,
      reply: declined,
      balanceCreditResolver: { ...walletPort, releaseSpendHold: release },
    });
    const request = { ...(await input()), ...saved };
    await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    await expectFundedHold(await original());
    expect(release).not.toHaveBeenCalled();
    await expireClaim();
    await scan();
    await scan();
    expect(posts).toHaveLength(1);
    expect(release).toHaveBeenCalledOnce();
    expect(await history(await original())).toEqual([created, rejected]);
  });

  it("payment-create-rejection-converges-once: uses a recorded rejection after lost journal acknowledgement and window close", async () => {
    await saveInstrument();
    const registry = createPostgresEvidenceWindowRegistration(pools.control);
    const windowId = "a".repeat(32);
    await registry.open({ windowId, retentionSeconds: windowRetentionSeconds });
    const correlation = createEvidenceWindowCorrelation(registry);
    const journal = createPostgresEvidenceWindowProviderWrite(pools.control);
    const { input, posts, services, scan } = fixture({
      correlation,
      reply: declined,
      journal: {
        ...journal,
        async complete(key, version, result) {
          const completed = await journal.complete(key, version, result);
          if (result.state === "failed" && result.rejection) throw new Error("synthetic journal acknowledgement lost");
          return completed;
        },
      },
    });
    await expect(services.createAccountPayment({ ...(await input()), ...saved }, context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    const id = await original();
    expect(await history(id)).toEqual([created]);
    expect(await hold(id)).toMatchObject({ status: "active" });
    const window = await registry.current();
    await registry.close({ windowId, expectedVersion: window!.version });
    await expireClaim();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 901_000);
    try {
      await scan();
    } finally {
      clock.mockRestore();
    }
    expect(await history(id)).toEqual([created, rejected]);
    expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-failed" });
    expect(posts).toHaveLength(1);
  });

  it.each([
    ["the answer", newCard],
    ["the answer, paying again before the credit is back", newCard],
    ["a webhook before the answer", newCard],
    ["a webhook before the answer", saved],
    ["a webhook after a lost answer", newCard],
    ["the scheduled check after a lost answer", newCard],
  ] as const)(
    "ends a declined card's payment once, from %s, and frees its credit for a retry: %o",
    async (from, card) => {
      const failed = "payments.payment-failed";
      const cancelled = "payments.payment-cancelled";
      const ref = "pi_syntheticCreation";
      let status = "requires_payment_method";
      const lost = from.endsWith("a lost answer");
      const { input, posts, services, scan } = fixture({
        reply: async (request) => {
          if (posts.length > 1) return session(request);
          const id = request.form.get("metadata[payment_id]")!;
          if (from === "a webhook before the answer") await services.processWebhook(signedDecline(id, ref), context);
          if (lost) throw new Error("synthetic declined, reply lost");
          return declined();
        },
        lookup: async () => Response.json({ data: [intent(await original(), status)] }),
        readIntent: async () => Response.json(intent(await original(), status)),
        cancelIntent: async () => {
          status = "canceled";
          return Response.json(intent(await original(), status));
        },
      });
      if (card === saved) await saveInstrument();
      const request = { ...(await input()), ...card };
      const pay = services.createAccountPayment(request, context);
      if (lost) await expect(pay).rejects.toMatchObject({ code: "payment_start_ambiguous" });
      else await expect(pay).resolves.toMatchObject({ status: "failed", failure_code: "card_declined" });
      const id = await original();
      if (lost) await expectFundedHold(id);
      await expireClaim();
      if (from === "the scheduled check after a lost answer") await scan();
      else
        await expect(services.processWebhook(signedDecline(id, ref), context)).resolves.toMatchObject({
          ignored: from === "a webhook before the answer",
        });

      expect(await history(id)).toEqual([created, attached, published, failed]);
      expect((await paymentEvents(id))[3]?.payload).toMatchObject({
        processorPaymentReference: ref,
        failureCode: "card_declined",
        balanceCreditAmount: "10.00",
      });
      await expect(services.getCheckoutPaymentStart(source.sourceReferenceId, accountId)).resolves.toEqual({
        state: "recorded",
        paymentId: id,
      });
      // Paying again with another card answers with the payment that ended, never a second charge.
      if (card === newCard)
        await expect(
          services.createAccountPayment({ ...request, confirmationTokenId: "ctoken_synthetic_replacement" }, context),
        ).resolves.toMatchObject({ payment_id: id, status: "failed" });
      expect(posts).toHaveLength(1);

      const payAgain = async () => (await services.recoverCheckoutPayment(await input(), context)).payment_id;
      let next = from.endsWith("before the credit is back") ? await payAgain() : null;
      await deliverCaptureToWallet(id);
      expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-failed" });
      await expireClaim();
      await expect(scan()).resolves.toMatchObject({ attention: 0 });
      const { rows } = await pools.payments.query(
        `SELECT operation.status, reservation.status AS reservation
       FROM payments_provider_operations AS operation
       JOIN payments_payment_creation_reservations AS reservation USING (payment_id)
       WHERE payment_id = $1`,
        [id],
      );
      expect(rows).toEqual([{ status: "succeeded", reservation: "failed" }]);

      next ??= await payAgain();
      expect(next).not.toBe(id);
      expect((await paymentEvents(next))[0]?.payload).toMatchObject({ balanceCreditAmount: "10.00" });
      expect(await hold(next)).toMatchObject({ status: "active" });
      expect(posts).toHaveLength(2);
      expect(await history(id)).toEqual([created, attached, published, failed, cancelled]);
    },
  );

  it.each(["pending", "wrong", "missing", "session"] as const)(
    "payment-create-unknown-reconciles-once: %s evidence after request claim",
    async (evidence) => {
      const { input, posts, services, scan } = fixture({
        reply: () => Response.json({ error: { message: "synthetic unqualified 400" } }, { status: 400 }),
        lookup: async () =>
          Response.json({
            data:
              evidence === "missing"
                ? []
                : [
                    intent(
                      evidence === "wrong" ? "pay_synthetic_wrong" : await original(),
                      evidence === "wrong" ? "requires_payment_method" : "processing",
                    ),
                  ],
          }),
      });
      const request = { ...(await input()), ...(evidence === "session" ? {} : newCard) };
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: evidence === "session" ? "payment_creation_in_progress" : "payment_start_ambiguous",
      });
      const id = await original();
      await expectFundedHold(id);
      const claim = await pools.payments.query<{ seconds: string }>(
        "SELECT EXTRACT(EPOCH FROM claim_expires_at - updated_at)::integer::text AS seconds FROM payments_work_claims WHERE work_kind = 'payment-creation'",
      );
      expect(claim.rows[0]?.seconds).toBe("60");
      await pools.payments.query(`UPDATE payments_work_claims SET
        updated_at = clock_timestamp() - interval '59 seconds',
        claim_expires_at = clock_timestamp() + interval '1 second' WHERE work_kind = 'payment-creation'`);
      expect(await claimPaymentCreations(pools.payments, "synthetic_early", 1)).toEqual([]);
      for (let run = 0; run < 4; run++) {
        await expireClaim();
        const result = await scan();
        if (evidence !== "pending") expect(result.attention).toBe(run >= 2 ? 1 : 0);
      }
      if (evidence === "pending") {
        expect(await history(id)).toEqual([created, attached, published]);
        const state = await hold(id);
        expect(state?.expires_at?.getTime()).toBe(state!.placed_at.getTime() + 72 * 60 * 60 * 1000);
      } else {
        expect(await history(id)).toEqual([created]);
        expect(await hold(id)).toMatchObject({ status: "active", expires_at: null });
        await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
          code: evidence === "session" ? "payment_creation_in_progress" : "payment_start_ambiguous",
        });
      }
      expect(posts).toHaveLength(1);
    },
  );

  it.each([
    ["open", { status: "open", payment_status: "unpaid" }, true],
    ["paid", { status: "complete", payment_status: "paid" }, true],
    ["expired", { status: "expired", payment_status: "unpaid" }, true],
    ["paid with another amount", { status: "complete", payment_status: "paid", amount_total: 1 }, false],
    ["missing", null, false],
    ["unreadable", "error", false],
  ] as const)(
    "looks up a Checkout Session whose reply was lost once it cannot be sent again: %s",
    async (_, held, joins) => {
      const lists: URLSearchParams[] = [];
      const found = async () => ({
        id: "cs_synthetic_creation",
        object: "checkout.session",
        amount_total: Number(posts[0]!.form.get("line_items[0][price_data][unit_amount]")),
        currency: posts[0]!.form.get("line_items[0][price_data][currency]"),
        metadata: { payment_id: await original() },
        ...(typeof held === "object" ? held : {}),
      });
      const { input, posts, services, scan } = fixture({
        reply: () => {
          throw new Error("synthetic accepted, reply lost");
        },
        listSessions: async (query) => {
          lists.push(query);
          if (held === "error") return Response.json({ error: { message: "synthetic outage" } }, { status: 500 });
          return Response.json({ data: held ? [await found()] : [], has_more: false });
        },
        readSession: async () => Response.json(await found()),
      });
      await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      const requestedAt = Date.parse(
        ((await paymentEvents(id))[0]!.payload as { providerRequestedAt: string }).providerRequestedAt,
      );
      await expireClaim();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 901_000);
      try {
        await scan();
      } finally {
        clock.mockRestore();
      }

      expect(posts).toHaveLength(1);
      expect(Number(lists[0]?.get("created[gte]")) * 1000).toBeLessThan(requestedAt);
      expect(Number(lists[0]?.get("created[lte]")) * 1000).toBeGreaterThan(requestedAt + 900_000);
      const captures = held && typeof held === "object" && held.payment_status === "paid" ? [captured] : [];
      expect(await history(id)).toEqual(joins ? [created, attached, published, ...captures] : [created]);
      if (joins) {
        const [, { payload }] = (await paymentEvents(id)) as [unknown, { payload: unknown }];
        expect(payload).toMatchObject({ processorPaymentReference: "cs_synthetic_creation" });
      } else await expectFundedHold(id);
    },
  );

  it("holds real credit after a governed unqualified 400, without replay or rejection", async () => {
    const registry = createPostgresEvidenceWindowRegistration(pools.control);
    const windowId = "a".repeat(32);
    await registry.open({ windowId, retentionSeconds: windowRetentionSeconds });
    const journal = createPostgresEvidenceWindowProviderWrite(pools.control);
    const sent = barrier();
    const response = barrier<Response>();
    const { input, posts, services, scan } = fixture({
      correlation: createEvidenceWindowCorrelation(registry),
      journal,
      reply: () => {
        sent.resolve();
        return response.promise;
      },
    });
    const start = expect(
      services.createAccountPayment({ ...(await input()), returnUrlBase: GOVERNED_RETURN_ORIGIN }, context),
    ).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    await sent.promise;
    try {
      await expectFundedHold(await original());
    } finally {
      response.resolve(Response.json({ error: { message: "synthetic unqualified 400" } }, { status: 400 }));
    }
    await start;
    await expireClaim();
    await scan();
    expect(posts).toHaveLength(1);
    const id = await original();
    expect(await history(id)).toEqual([created]);
    await expectFundedHold(id);
    expect(await journal.readWindow(windowId)).toMatchObject([{ state: "pending", replayAttempts: 0 }]);
  });

  it.each(["session", "saved", "inline", "agentic"] as const)(
    "refuses a loopback 307 for %s without releasing the funded hold",
    async (branch) => {
      if (branch === "saved") await saveInstrument();
      const requests: string[] = [];
      const server = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        req.resume();
        if (req.url?.startsWith("/v1/confirmation_tokens/")) {
          res.end(JSON.stringify({ payment_method_preview: { type: "card" } }));
        } else if (req.url === "/v1/customers") {
          res.end(JSON.stringify({ id: "cus_synthetic_creation" }));
        } else if (req.url === "/redirect-target") {
          res.end(JSON.stringify(intent("pay_synthetic_redirect", "succeeded")));
        } else {
          res.writeHead(307, { location: "/redirect-target" }).end();
        }
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a loopback socket");
        const { input, services } = fixture({ loopback: `http://127.0.0.1:${address.port}` });
        const request = {
          ...(await input()),
          ...(branch === "saved" ? saved : branch === "inline" ? newCard : branch === "agentic" ? agentic : {}),
        };
        await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
          code: branch === "inline" ? "payment_start_ambiguous" : "payment_creation_in_progress",
        });
        expect(requests).not.toContain("POST /redirect-target");
        expect(
          requests.filter((request) => /^POST \/v1\/(?:payment_intents|checkout\/sessions)$/.test(request)),
        ).toEqual([branch === "session" ? "POST /v1/checkout/sessions" : "POST /v1/payment_intents"]);
        const id = await original();
        expect(await history(id)).toEqual([created]);
        await expectFundedHold(id);
      } finally {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("does not attach a wrong-kind Session reply, then attaches a qualified paid Session exactly once", async () => {
    const { input, posts, services, scan } = fixture({
      reply: (request) =>
        posts.length === 1
          ? Response.json({
              ...intent(request.form.get("metadata[payment_id]")!, "open"),
              object: "payment_intent",
            })
          : session(request, true),
    });
    await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    const id = await original();
    expect(await history(id)).toEqual([created]);
    await expectFundedHold(id);
    await expireClaim();
    await scan();
    await scan();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ body: posts[0]!.body, key: posts[0]!.key });
    expect(await history(id)).toEqual([created, attached, published, captured]);
  });

  it("applies a verified Session-to-Intent refund once, ignoring another PI with the same payment metadata", async () => {
    const linkedIntent = "pi_synthetic_linked";
    const { input, services } = fixture({
      reply: (request) => session(request, true),
      readSession: () =>
        Response.json({
          id: "cs_synthetic_creation",
          object: "checkout.session",
          payment_intent: linkedIntent,
        }),
    });
    const { payment_id: id } = await services.createAccountPayment(await input(), context);
    const refund = (reference: string) => {
      const at = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: `evt_synthetic_refund_${reference}`,
        created: at,
        type: "refund.updated",
        data: {
          object: {
            id: `re_synthetic_${reference}`,
            object: "refund",
            status: "succeeded",
            payment_intent: reference,
            amount: 200,
            currency: "usd",
            metadata: { payment_id: id, order_ids: orderId },
          },
        },
      });
      return {
        rawBody,
        signatureHeader: `t=${at},v1=${createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex")}`,
      };
    };
    await expect(services.processWebhook(refund("pi_synthetic_unrelated"), context)).resolves.toMatchObject({
      ignored: true,
    });
    const linked = refund(linkedIntent);
    await expect(services.processWebhook(linked, context)).resolves.toMatchObject({ ignored: false });
    await expect(services.processWebhook(linked, context)).resolves.toMatchObject({ ignored: true });
    expect(await history(id)).toEqual([created, attached, published, captured, "payments.payment-refunded"]);
    expect((await paymentEvents(id)).at(-1)?.payload).toMatchObject({ refundedAmount: "2.00" });
  });

  describe("what Stripe reports against the payment intent of a Checkout Session payment", () => {
    const disputed = "payments.payment-disputed";
    const linkedIntent = "pi_syntheticCreation";
    const sessionWith = (paymentIntent: string | null) =>
      Response.json({ id: "cs_synthetic_creation", object: "checkout.session", payment_intent: paymentIntent });

    function signed(id: string, type: string, object: Record<string, unknown>) {
      const at = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({ id, created: at, type, data: { object } });
      const digest = createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex");
      return { rawBody, signatureHeader: `t=${at},v1=${digest}` };
    }
    // As Stripe sends it: a dispute names the intent and the charge, and carries none of our metadata.
    const dispute = (id: string, change: "created" | "updated" | "closed", status: string, more = {}) =>
      signed(id, `charge.dispute.${change}`, {
        id: "dp_synthetic_session",
        object: "dispute",
        charge: "ch_synthetic_session",
        payment_intent: linkedIntent,
        amount: 15_00,
        currency: "usd",
        reason: "product_not_received",
        status,
        evidence_details: { due_by: 1_785_801_600 },
        metadata: {},
        ...more,
      });
    const warning = signed("evt_synthetic_warning", "radar.early_fraud_warning.created", {
      id: "issfr_synthetic_session",
      object: "radar.early_fraud_warning",
      actionable: false,
      charge: "ch_synthetic_refunded",
      payment_intent: linkedIntent,
      fraud_type: "made_with_stolen_card",
    });
    const review = (change: "opened" | "closed") =>
      signed(`evt_synthetic_review_${change}`, `review.${change}`, {
        id: "prv_synthetic_session",
        object: "review",
        charge: "ch_synthetic_refunded",
        payment_intent: linkedIntent,
        reason: change === "opened" ? "rule" : "approved",
        ...(change === "closed" ? { closed_reason: "approved" } : {}),
      });

    async function paidSession(overrides: Parameters<typeof fixture>[0] = {}) {
      let paymentId = "";
      const mounted = fixture({
        reply: (request) =>
          request.form.has("metadata[order_ids]") && !request.form.has("payment_intent")
            ? session(request, true)
            : Response.json({ id: "dp_synthetic_session", status: "under_review" }),
        readSession: () => sessionWith(linkedIntent),
        readIntent: () => Response.json(intent(paymentId, "succeeded")),
        ...overrides,
      });
      ({ payment_id: paymentId } = await mounted.services.createAccountPayment(await mounted.input(), context));
      expect(await history(paymentId)).toEqual([created, attached, published, captured]);
      await projectPayment(paymentId);
      return { ...mounted, id: paymentId };
    }

    it("records a dispute, sends its evidence, debits the seller and gives the money back when it is won", async () => {
      const { id, services, fetch } = await paidSession();
      const opened = dispute("evt_synthetic_opened", "created", "needs_response");
      await expect(services.processWebhook(opened, context)).resolves.toEqual({ received: true, ignored: false });
      await expect(services.processWebhook(opened, context)).resolves.toMatchObject({
        failure_class: "inbox-conflict",
      });
      expect(await history(id)).toEqual([created, attached, published, captured, disputed]);
      const recorded = (await paymentEvents(id)).at(-1)!.payload;
      expect(recorded).toMatchObject({
        providerDisputeId: "dp_synthetic_session",
        providerChargeReference: "ch_synthetic_session",
        processorPaymentReference: "cs_synthetic_creation",
        disputeLifecycleState: "created",
        amount: "15.00",
        sellerPayouts: [expect.objectContaining({ sellerAccountId: "acc_synthetic_seller", orderId })],
      });

      await pools.payments.query(
        `INSERT INTO payments_fulfillment_dispute_evidence_sources
           (shipment_id, order_id, buyer_account_id, seller_account_id, status, carrier_name, tracking_identifier,
            label_attached_at, updated_at)
         VALUES ('shp_synthetic_session', $1, $2, 'acc_synthetic_seller', 'label-attached', 'USPS', '9400000001',
                 now(), now())`,
        [orderId, accountId],
      );
      await expect(services.submitDisputeEvidence(recorded as never, context)).resolves.toMatchObject({
        status: "submitted",
        providerDisputeId: "dp_synthetic_session",
      });
      const sent = fetch.mock.calls.filter(([url]) => url.endsWith("/v1/disputes/dp_synthetic_session"));
      expect(sent).toHaveLength(1);
      expect(new URLSearchParams(String(sent[0]![1].body)).get("evidence[shipping_tracking_number]")).toBe(
        "9400000001",
      );

      // Our evidence leaves our payment id on the dispute, so Stripe's next reports carry it.
      const metadata = { payment_id: id };
      await expect(
        services.processWebhook(dispute("evt_synthetic_updated", "updated", "under_review", { metadata }), context),
      ).resolves.toMatchObject({ ignored: false });
      const sellerEntries = async () => {
        await deliverCaptureToWallet(id);
        const events = await createPostgresEventStore({ pool: pools.settlement }).readStream({
          streamId: "settlement.wallet-acc_synthetic_seller",
        });
        return events
          .map(({ payload }) => payload)
          .filter(({ ledgerEntryId }) => String(ledgerEntryId).startsWith("led_chargeback_"))
          .map(({ direction, amount }) => ({ direction, amount }));
      };
      const debited = await sellerEntries();
      expect(debited).toEqual([{ direction: "debit", amount: expect.any(String) }]);

      await expect(
        services.processWebhook(dispute("evt_synthetic_won", "closed", "won", { metadata }), context),
      ).resolves.toMatchObject({ ignored: false });
      expect((await paymentEvents(id)).at(-1)?.payload).toMatchObject({ disputeLifecycleState: "won" });
      expect(await sellerEntries()).toEqual([...debited, { direction: "credit", amount: debited[0]!.amount }]);
    });

    it("records a lost dispute", async () => {
      const { id, services } = await paidSession();
      await services.processWebhook(dispute("evt_synthetic_opened", "created", "needs_response"), context);
      await services.processWebhook(dispute("evt_synthetic_lost", "closed", "lost"), context);
      expect((await paymentEvents(id)).at(-1)?.payload).toMatchObject({ disputeLifecycleState: "lost" });
    });

    it("records a fraud warning and a fraud review", async () => {
      const { id, services } = await paidSession();
      for (const report of [review("opened"), review("closed"), warning]) {
        await expect(services.processWebhook(report, context)).resolves.toMatchObject({ ignored: false });
      }
      expect((await history(id)).slice(4, 7)).toEqual([
        "payments.payment-fraud-review-opened",
        "payments.payment-fraud-review-closed",
        "payments.payment-fraud-warning-received",
      ]);
    });

    it("leaves out a report about an intent that is not the session's, and says so once", async () => {
      const { id, services, signals } = await paidSession({ readSession: () => sessionWith("pi_synthetic_other") });
      signals.length = 0;
      const opened = dispute("evt_synthetic_opened", "created", "needs_response");
      for (const report of [opened, opened]) {
        await expect(services.processWebhook(report, context)).resolves.toMatchObject({ ignored: true });
      }
      expect(await history(id)).toEqual([created, attached, published, captured]);
      expect(signals.filter(({ causeCode }) => causeCode === "payment_webhook_reference_mismatch")).toEqual([
        {
          endpoint: "payments",
          failureClass: "handler-failure",
          outcome: "ignored",
          statusCode: 200,
          retryable: false,
          providerEventId: "evt_synthetic_opened",
          eventKind: "payment-disputed",
          invariantCode: undefined,
          causeCode: "payment_webhook_reference_mismatch",
        },
      ]);
    });

    it.each(["session", "session without an intent", "intent"] as const)(
      "asks for the report again when the %s cannot be read, and then records it",
      async (failing) => {
        let broken = true;
        let paymentId = "";
        const outage = () => Response.json({ error: { type: "api_error" } }, { status: 500 });
        const { id, services } = await paidSession({
          readSession: () => {
            if (!broken || failing === "intent") return sessionWith(linkedIntent);
            return failing === "session" ? outage() : sessionWith(null);
          },
          readIntent: () => (broken && failing === "intent" ? outage() : Response.json(intent(paymentId, "succeeded"))),
        });
        paymentId = id;
        const opened = dispute("evt_synthetic_opened", "created", "needs_response");
        await expect(services.processWebhook(opened, context)).rejects.toMatchObject({
          failureClass: "handler-failure",
          retryable: true,
        });
        expect(await history(id)).toEqual([created, attached, published, captured]);
        broken = false;
        await expect(services.processWebhook(opened, context)).resolves.toMatchObject({ ignored: false });
        expect((await history(id)).at(-1)).toBe(disputed);
      },
    );

    it("asks for the report again while the payment's creation is not settled", async () => {
      const { input, services, scan, posts } = fixture({
        reply: (request) => {
          if (posts.length === 1) throw new Error("synthetic accepted, reply lost");
          return session(request, true);
        },
        readSession: () => sessionWith(linkedIntent),
      });
      await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      const opened = dispute("evt_synthetic_opened", "created", "needs_response", { metadata: { payment_id: id } });
      await expect(services.processWebhook(opened, context)).rejects.toMatchObject({ retryable: true });
      expect(await history(id)).toEqual([created]);
      await expireClaim();
      await scan();
      await expect(services.processWebhook(opened, context)).resolves.toMatchObject({ ignored: false });
      expect(await history(id)).toEqual([created, attached, published, captured, disputed]);
    });

    it("asks Stripe before it opens a transaction, and not at all for a repeated report", async () => {
      let open = 0;
      let opened = 0;
      const db: PgTransactionalPool = {
        query: pools.payments.query.bind(pools.payments),
        async connect() {
          const client = await pools.payments.connect();
          return {
            release: client.release.bind(client),
            async query<Row>(sql: string, params?: readonly unknown[]) {
              if (/^\s*BEGIN/i.test(sql)) {
                open += 1;
                opened += 1;
              }
              try {
                return await client.query<Row>(sql, params);
              } finally {
                if (/^\s*(COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql)) open -= 1;
              }
            },
          };
        },
      };
      const asked: [string, number][] = [];
      let outage = false;
      let paymentId = "";
      const { id, services } = await paidSession({
        db,
        readSession: () => {
          if (outage) return Response.json({ error: { type: "api_error" } }, { status: 500 });
          asked.push(["session", open]);
          return sessionWith(linkedIntent);
        },
        readIntent: () => {
          if (outage) return Response.json({ error: { type: "api_error" } }, { status: 500 });
          asked.push(["intent", open]);
          return Response.json(intent(paymentId, "succeeded"));
        },
      });
      paymentId = id;
      asked.length = 0;
      opened = 0;
      const report = dispute("evt_synthetic_opened", "created", "needs_response");
      await expect(services.processWebhook(report, context)).resolves.toMatchObject({ ignored: false });
      expect(asked).toEqual([
        ["intent", 0],
        ["session", 0],
      ]);
      expect(opened).toBeGreaterThan(0);

      outage = true;
      await expect(services.processWebhook(report, context)).resolves.toMatchObject({
        failure_class: "inbox-conflict",
      });
    });

    it("asks for the report again when the payment got its session after it was looked up", async () => {
      let atNextTransaction: (() => Promise<unknown>) | null = null;
      const db: PgTransactionalPool = {
        query: pools.payments.query.bind(pools.payments),
        async connect() {
          const first = atNextTransaction;
          atNextTransaction = null;
          await first?.();
          return pools.payments.connect();
        },
      };
      const { input, services, scan, posts } = fixture({
        db,
        reply: (request) => {
          if (posts.length === 1) throw new Error("synthetic accepted, reply lost");
          return session(request, true);
        },
        readSession: () => sessionWith(linkedIntent),
      });
      await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      await expireClaim();
      atNextTransaction = scan;
      const opened = dispute("evt_synthetic_opened", "created", "needs_response", { metadata: { payment_id: id } });
      await expect(services.processWebhook(opened, context)).rejects.toMatchObject({ retryable: true });
      expect(await history(id)).toEqual([created, attached, published, captured]);
      await expect(services.processWebhook(opened, context)).resolves.toMatchObject({ ignored: false });
      expect(await history(id)).toEqual([created, attached, published, captured, disputed]);
    });

    describe("whose webhook never arrived", () => {
      const hour = 60 * 60 * 1000;
      const listed = (...reports: { rawBody: string }[]) =>
        Response.json({ has_more: false, data: reports.map(({ rawBody }) => JSON.parse(rawBody) as unknown) });
      const eventLists = (fetch: ReturnType<typeof fixture>["fetch"]) =>
        fetch.mock.calls.filter(([url]) => url.includes("/v1/events?")).length;
      const unknownIntent = (n: number) =>
        dispute(`evt_synthetic_unknown_${n}`, "created", "needs_response", {
          id: `dp_synthetic_unknown_${n}`,
          payment_intent: `pi_synthetic_unknown_${n}`,
        });
      const runs = async () =>
        (
          await pools.payments.query<{ status: string; checked_count: number }>(
            "SELECT status, checked_count FROM payments_reconciliation_runs WHERE kind = 'processor-dispute-reports' ORDER BY completed_at",
          )
        ).rows;

      it("records an order payment's dispute and its outcome once, asking Stripe once an hour", async () => {
        const opened = dispute("evt_synthetic_opened", "created", "needs_response");
        const won = dispute("evt_synthetic_won", "closed", "won");
        let paymentId = "";
        const { id, services, fetch, signals, lookUpMissedDisputes } = await paidSession({
          // Stripe lists the newest first.
          listEvents: () => listed(won, opened),
          readIntent: () => Response.json(intent(paymentId, "succeeded")),
        });
        paymentId = id;
        signals.length = 0;
        const now = new Date();
        await expect(lookUpMissedDisputes(now)).resolves.toEqual({
          asked: true,
          missed: 2,
          recorded: ["evt_synthetic_opened", "evt_synthetic_won"],
          waiting: [],
          attention: [],
        });
        const states = async () =>
          (await paymentEvents(id))
            .filter(({ eventType }) => eventType === disputed)
            .map(({ payload }) => payload.disputeLifecycleState);
        expect(await states()).toEqual(["created", "won"]);
        // No webhook arrived, so none is counted.
        expect(signals).toEqual([]);

        for (const late of [opened, won]) {
          await expect(services.processWebhook(late, context)).resolves.toMatchObject({
            failure_class: "inbox-conflict",
          });
        }
        await expect(lookUpMissedDisputes(new Date(now.getTime() + hour / 2))).resolves.toMatchObject({ asked: false });
        expect(eventLists(fetch)).toBe(1);
        await expect(lookUpMissedDisputes(new Date(now.getTime() + hour + 1))).resolves.toEqual({
          asked: true,
          missed: 0,
          recorded: [],
          waiting: [],
          attention: [],
        });
        expect(eventLists(fetch)).toBe(2);
        expect(await states()).toEqual(["created", "won"]);
        expect(await runs()).toEqual([
          { status: "completed", checked_count: 2 },
          { status: "completed", checked_count: 0 },
        ]);
      });

      it("records the other reports when one of them cannot be recorded", async () => {
        let paymentId = "";
        const { id, lookUpMissedDisputes } = await paidSession({
          listEvents: () => listed(dispute("evt_synthetic_opened", "created", "needs_response"), unknownIntent(1)),
          readIntent: () => Response.json(intent(paymentId, "succeeded")),
        });
        paymentId = id;
        await expect(lookUpMissedDisputes()).resolves.toMatchObject({
          missed: 2,
          recorded: ["evt_synthetic_opened"],
          attention: [
            {
              provider_event_id: "evt_synthetic_unknown_1",
              reason: expect.stringMatching(/^dispute-report-not-recorded:/),
            },
          ],
        });
        expect((await history(id)).at(-1)).toBe(disputed);
        expect(await runs()).toEqual([{ status: "attention-required", checked_count: 2 }]);
      });

      it("tells once that a report is about another payment's intent", async () => {
        const { id, lookUpMissedDisputes } = await paidSession({
          listEvents: () => listed(dispute("evt_synthetic_opened", "created", "needs_response")),
          readSession: () => sessionWith("pi_synthetic_other"),
        });
        const now = Date.now();
        await expect(lookUpMissedDisputes(new Date(now))).resolves.toMatchObject({
          missed: 1,
          recorded: [],
          attention: [{ provider_event_id: "evt_synthetic_opened", reason: "dispute-of-another-payment" }],
        });
        await expect(lookUpMissedDisputes(new Date(now + hour + 1))).resolves.toMatchObject({
          asked: true,
          missed: 0,
          attention: [],
        });
        expect(await history(id)).not.toContain(disputed);
      });

      it("looks for the payment of a report for a day, then tells once that there is none", async () => {
        const readIntent = vi.fn(() => Response.json({ id: linkedIntent, status: "succeeded", metadata: {} }));
        const { services, lookUpMissedDisputes } = fixture({
          listEvents: () => listed(dispute("evt_synthetic_opened", "created", "needs_response")),
          readIntent,
        });
        const now = Date.now();
        const lookUp = (hours: number) => lookUpMissedDisputes(new Date(now + hours * (hour + 1)));
        await expect(lookUp(1)).resolves.toMatchObject({ waiting: ["evt_synthetic_opened"], attention: [] });
        await expect(lookUp(2)).resolves.toMatchObject({ waiting: ["evt_synthetic_opened"], attention: [] });
        await expect(lookUp(25)).resolves.toMatchObject({
          waiting: [],
          attention: [{ provider_event_id: "evt_synthetic_opened", reason: "dispute-of-no-payment" }],
        });
        readIntent.mockClear();
        await expect(lookUp(26)).resolves.toMatchObject({ asked: true, missed: 0, waiting: [], attention: [] });
        expect(readIntent).not.toHaveBeenCalled();
        // Only the lookup leaves it out: its webhook is still handled when it comes.
        await expect(
          services.processWebhook(dispute("evt_synthetic_opened", "created", "needs_response"), context),
        ).rejects.toMatchObject({ retryable: true });
      });

      it("keeps trying a report whose payment is not settled yet", async () => {
        let paymentId = "";
        const { input, services, scan, posts, lookUpMissedDisputes } = fixture({
          reply: (request) => {
            if (posts.length === 1) throw new Error("synthetic accepted, reply lost");
            return session(request, true);
          },
          listEvents: () =>
            listed(
              dispute("evt_synthetic_opened", "created", "needs_response", { metadata: { payment_id: paymentId } }),
            ),
          readSession: () => sessionWith(linkedIntent),
        });
        await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
          code: "payment_creation_in_progress",
        });
        paymentId = await original();
        const now = Date.now();
        for (const hours of [25, 50]) {
          await expect(lookUpMissedDisputes(new Date(now + hours * hour))).resolves.toMatchObject({
            missed: 1,
            attention: [{ reason: "dispute-report-not-recorded:payment_webhook_target_not_ready" }],
          });
        }
        await expireClaim();
        await scan();
        await expect(lookUpMissedDisputes(new Date(now + 75 * hour))).resolves.toMatchObject({
          recorded: ["evt_synthetic_opened"],
        });
      });

      it("takes at most twenty reports in a lookup, and reaches all of them in turn", async () => {
        const reports = Array.from({ length: 25 }, (_, n) => unknownIntent(n));
        const { lookUpMissedDisputes } = fixture({ listEvents: () => listed(...reports) });
        const now = Date.now();
        const reached = new Set<string | null>();
        for (const at of [now, now + hour + 1]) {
          const { missed, attention } = await lookUpMissedDisputes(new Date(at));
          expect(missed).toBe(25);
          expect(attention).toHaveLength(20);
          for (const { provider_event_id } of attention) reached.add(provider_event_id);
        }
        expect(reached.size).toBe(25);
      });

      it("asks again on the next pass when Stripe does not list its reports", async () => {
        let outage = true;
        let paymentId = "";
        const { id, fetch, lookUpMissedDisputes } = await paidSession({
          listEvents: () =>
            outage
              ? Response.json({ error: { type: "api_error" } }, { status: 500 })
              : listed(dispute("evt_synthetic_opened", "created", "needs_response")),
          readIntent: () => Response.json(intent(paymentId, "succeeded")),
        });
        paymentId = id;
        await expect(lookUpMissedDisputes()).resolves.toMatchObject({
          asked: true,
          attention: [{ provider_event_id: null, reason: "dispute-reports-not-listed" }],
        });
        expect(await runs()).toEqual([]);
        const before = eventLists(fetch);
        outage = false;
        await expect(lookUpMissedDisputes()).resolves.toMatchObject({ recorded: ["evt_synthetic_opened"] });
        expect(eventLists(fetch)).toBe(before + 1);
      });
    });
  });

  it.each(["session", "intent", "balance"] as const)(
    "payment-create-crash-boundaries-converge: %s capture lost acknowledgement",
    async (branch) => {
      const crash = interceptTransactions(
        (sql) => sql.includes("INSERT INTO payments_provider_idempotency_keys"),
        "lost-ack",
      );
      if (branch === "intent") await saveInstrument();
      const { input, posts, services, scan } = fixture({
        db: crash.db,
        reply: (request) =>
          branch === "session"
            ? session(request, true)
            : Response.json({
                ...intent(request.form.get("metadata[payment_id]")!, "succeeded"),
                amount_received: Number(request.form.get("amount")),
                currency: request.form.get("currency"),
              }),
      });
      const request = {
        ...(await input(branch === "balance" ? "25.00" : "10.00")),
        ...(branch === "intent" ? saved : {}),
      };
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      expect(await history(id)).toEqual([created, attached, published, captured]);
      expect(await hold(id)).toMatchObject({ status: "active", expires_at: null });
      expect(await wallets().sweepExpiredSpendHolds({ now: afterBackstop() }, context)).toMatchObject({ released: 0 });
      await deliverCaptureToWallet(id);
      await deliverCaptureToWallet(id);
      expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-captured" });
      const events = await walletEvents();
      const debits = events.filter(({ payload }) => payload.direction === "debit");
      const releases = events.filter(({ eventType }) => eventType === "settlement.wallet.spend-hold-released");
      expect(debits).toHaveLength(1);
      expect(releases).toHaveLength(1);
      expect(debits[0]!.streamVersion).toBeLessThan(releases[0]!.streamVersion);
      await expireClaim();
      expect(await scan()).toMatchObject({ provider_operations_resolved: 1 });
      expect(posts).toHaveLength(branch === "balance" ? 0 : 1);
    },
  );

  it.each(["key-drift", "deadline"] as const)(
    "payment-create-unknown-reconciles-once: no replay after %s",
    async (scenario) => {
      const lostAck = interceptTransactions(
        (sql, params) => sql.includes("event_store_events") && JSON.stringify(params)?.includes(created),
        "lost-ack",
      );
      const { input, services, posts, scan } = fixture({ db: lostAck.db });
      const request = await input();
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      expect(await history(id)).toEqual([created]);
      expect(posts).toHaveLength(0);
      expect(await hold(id)).toMatchObject({ status: "active", expires_at: null });
      if (scenario === "key-drift")
        await pools.payments.query(
          "UPDATE payments_provider_operations SET idempotency_key = 'synthetic-drift' WHERE payment_id = $1",
          [id],
        );
      await expireClaim();
      const clock = scenario === "deadline" ? vi.spyOn(Date, "now").mockReturnValue(Date.now() + 901_000) : null;
      try {
        await scan();
      } finally {
        clock?.mockRestore();
      }
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      expect(await history(id)).toEqual([created]);
      expect(posts).toHaveLength(0);
    },
  );

  it("does not replay a direct Payment under a newly open governed mode", async () => {
    const registry = createPostgresEvidenceWindowRegistration(pools.control);
    const windowId = "a".repeat(32);
    const journal = createPostgresEvidenceWindowProviderWrite(pools.control);
    const { input, services, posts, scan } = fixture({
      correlation: createEvidenceWindowCorrelation(registry),
      journal,
      reply: () => {
        throw new Error("synthetic direct reply lost");
      },
    });
    await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    const id = await original();
    await expectFundedHold(id);
    await registry.open({ windowId, retentionSeconds: windowRetentionSeconds });
    await expireClaim();
    await scan();
    expect(posts).toHaveLength(1);
    expect(await history(id)).toEqual([created]);
    await expectFundedHold(id);
    expect(await journal.readWindow(windowId)).toEqual([]);
  });

  it("never replays an agentic request in the worker after losing its create response", async () => {
    const { input, services, fetch, posts, scan } = fixture({
      reply: () => {
        throw new Error("synthetic agentic reply lost");
      },
    });
    await expect(services.createAccountPayment({ ...(await input()), ...agentic }, context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    const id = await original();
    await expectFundedHold(id);
    expect(posts[0]?.form.get("shared_payment_granted_token")).toBe(agentic.agenticPayment.sharedPaymentGrantedToken);
    expect(JSON.stringify(await paymentEvents(id))).not.toContain(agentic.agenticPayment.sharedPaymentGrantedToken);
    await expireClaim();
    await scan();
    expect(posts).toHaveLength(1);
    expect(fetch.mock.calls.some(([url]) => url.includes("/payment_intents/search"))).toBe(true);
    expect(await history(id)).toEqual([created]);
    await expectFundedHold(id);
  });

  it("never rejects a Payment or releases credit for a bare write-failed journal entry", async () => {
    const registry = createPostgresEvidenceWindowRegistration(pools.control);
    const windowId = "a".repeat(32);
    await registry.open({ windowId, retentionSeconds: windowRetentionSeconds });
    const journal = createPostgresEvidenceWindowProviderWrite(pools.control);
    const { input, services, posts, scan } = fixture({
      correlation: createEvidenceWindowCorrelation(registry),
      journal,
      reply: () => {
        throw new Error("synthetic governed reply lost");
      },
    });
    await expect(
      services.createAccountPayment({ ...(await input()), returnUrlBase: GOVERNED_RETURN_ORIGIN }, context),
    ).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    const id = await original();
    await expectFundedHold(id);
    const [row] = await journal.readWindow(windowId);
    expect(row).toMatchObject({ state: "pending" });
    requireProviderWrite(await journal.complete(row!.key, row!.version, { state: "failed" }));
    await expireClaim();
    await scan();
    expect(posts).toHaveLength(1);
    expect(await history(id)).toEqual([created]);
    await expectFundedHold(id);
    expect((await journal.readWindow(windowId))[0]?.rejection).toBeUndefined();
  });

  it("refuses malformed creation history before worker transport or wallet changes", async () => {
    const { input, services, posts, scan } = fixture({
      reply: () => {
        throw new Error("synthetic reply lost");
      },
    });
    await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    const id = await original();
    await expectFundedHold(id);
    const [root] = await paymentEvents(id);
    await createPostgresEventStore({ pool: pools.payments }).appendToStream({
      streamId: `payments.payment-${id}`,
      expectedVersion: 1,
      events: [{ eventType: created, payload: root!.payload }],
      context,
    });
    await expireClaim();
    expect(await scan()).toMatchObject({ attention: 1, provider_operations_resolved: 0 });
    expect(posts).toHaveLength(1);
    expect(await history(id)).toEqual([created, created]);
    await expectFundedHold(id);
  });

  it.each(["sweep-first", "place-first"] as const)("payment-create-sweep-fences-creator: %s", async (order) => {
    const reached = barrier();
    const resume = barrier();
    const port = wallet();
    const { services, input, scan, posts } = fixture({
      balanceCreditResolver: {
        ...port,
        async placeSpendHold(args, ctx) {
          const place = () => port.placeSpendHold(args, ctx);
          const first = order === "place-first" ? await place() : null;
          reached.resolve();
          await resume.promise;
          return first ?? place();
        },
      },
    });
    const starting = services.createAccountPayment(await input(), context);
    const result = expect(starting).rejects.toBeDefined();
    await reached.promise;
    try {
      await pools.payments.query(
        "UPDATE payments_payment_creation_reservations SET created_at = clock_timestamp() - interval '16 minutes'",
      );
      await scan();
    } finally {
      resume.resolve();
    }
    await result;
    expect(posts).toHaveLength(0);
    expect((await hold(await original()))?.status ?? "retired").not.toBe("active");
  });

  it.each(["rollback", "lost-ack"] as const)("payment-create-sweep-fences-creator: cleanup %s", async (fault) => {
    const transaction = interceptTransactions((sql) => sql.includes("SET status = 'failed', release_pending"), fault);
    const port = wallet();
    const retire = vi.fn(port.retireSpendHold);
    const { services, input, scan, posts } = fixture({
      db: transaction.db,
      balanceCreditResolver: { ...port, retireSpendHold: retire },
    });
    const underlyingFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/customers")) throw new Error("Synthetic customer setup failed before create");
      return underlyingFetch(url, init);
    });
    await expect(
      services.createAccountPayment({ ...(await input()), isGuestCheckout: false }, context),
    ).rejects.toThrow(fault === "rollback" ? "synthetic rollback" : "synthetic lost acknowledgement");
    const id = await original();
    expect(await history(id)).toEqual([]);
    expect(await hold(id)).toMatchObject({ status: "active", expires_at: null });
    expect(retire).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
    if (fault === "rollback")
      await pools.payments.query(
        "UPDATE payments_payment_creation_reservations SET created_at = clock_timestamp() - interval '16 minutes' WHERE payment_id = $1",
        [id],
      );
    await scan();
    await scan();
    expect(retire).toHaveBeenCalledOnce();
    expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-cancelled" });
  });

  it("payment-create-sweep-fences-creator: a refused hold intent places no hold and sends nothing", async () => {
    const port = wallet();
    const place = vi.fn(port.placeSpendHold);
    const { services, input, posts } = fixture({
      db: {
        connect: pools.payments.connect.bind(pools.payments),
        async query<Row>(sql: string, params?: readonly unknown[]) {
          if (sql.includes("SET hold_intent_at")) return { rows: [] };
          return pools.payments.query<Row>(sql, params);
        },
      },
      balanceCreditResolver: { ...port, placeSpendHold: place },
    });
    await expect(services.createAccountPayment(await input(), context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    expect(await history(await original())).toEqual([]);
    expect(place).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });

  it("payment-create-unknown-crosses-hold-expiry-safely and payment-create-reconciliation-webhook-race", async () => {
    const looking = barrier();
    const reply = barrier<Response>();
    const { input, services, scan, posts } = fixture({
      reply: () => {
        throw new Error("synthetic lost response");
      },
      lookup: () => {
        looking.resolve();
        return reply.promise;
      },
    });
    await expect(services.createAccountPayment({ ...(await input()), ...newCard }, context)).rejects.toMatchObject({
      code: "payment_start_ambiguous",
    });
    const id = await original();
    expect(await hold(id)).toMatchObject({ status: "active", expires_at: null });
    expect(await wallets().sweepExpiredSpendHolds({ now: afterBackstop() }, context)).toMatchObject({ released: 0 });
    await expireClaim();
    const reconciling = scan();
    await looking.promise;
    try {
      await expect(services.processWebhook(signedCapture(id), context)).resolves.toMatchObject({ ignored: false });
      await expect(services.processWebhook(signedCapture(id), context)).resolves.toMatchObject({ ignored: true });
    } finally {
      reply.resolve(Response.json({ data: [intent(id, "succeeded")] }));
    }
    await reconciling;
    expect(await history(id)).toEqual([created, attached, published, captured]);
    await deliverCaptureToWallet(id);
    await deliverCaptureToWallet(id);
    expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-captured" });
    expect((await walletEvents()).filter((event) => event.payload.direction === "debit")).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it("attaches a captured payment it looked up only for the amount asked for", async () => {
    let received = 1;
    const { input, posts, services, scan } = fixture({
      reply: () => {
        throw new Error("synthetic lost response");
      },
      lookup: async () =>
        Response.json({ data: [{ ...intent(id, "succeeded"), amount_received: received, currency: "usd" }] }),
    });
    await expect(services.createAccountPayment({ ...(await input()), ...newCard }, context)).rejects.toMatchObject({
      code: "payment_start_ambiguous",
    });
    const id = await original();
    await expireClaim();
    await scan();
    expect(await history(id)).toEqual([created]);
    await expect(services.processWebhook(signedCapture(id, "ch_synthetic_refunded"), context)).resolves.toMatchObject({
      ignored: true,
      failure_class: "handler-failure",
    });
    expect(await history(id)).toEqual([created]);

    received = Number(posts[0]!.form.get("amount"));
    await expireClaim();
    await scan();
    expect(await history(id)).toEqual([created, attached, published, captured]);
  });

  it.each([
    ["a capture of another amount", { status: "succeeded", amount_received: 1, currency: "usd" }],
    ["a capture in another currency", { status: "succeeded", amount_received: 15_00, currency: "cad" }],
    ["a capture without an amount", { status: "succeeded", amount_received: 0, currency: "usd" }],
    ["a cancellation of another amount", { status: "canceled", amount: 1, currency: "usd" }],
    ["a cancellation in another currency", { status: "canceled", amount: 15_00, currency: "cad" }],
  ])("records nothing and sends nothing new when the answer to a creation is %s", async (_, answer) => {
    await saveInstrument();
    const { input, posts, services, scan } = fixture({
      reply: (request) => Response.json({ ...intent(request.form.get("metadata[payment_id]")!), ...answer }),
      lookup: async () => Response.json({ data: [{ ...intent(await original()), ...answer }] }),
    });
    const request = { ...(await input()), ...saved };
    const refused = { code: "payment_creation_in_progress" };
    await expect(services.createAccountPayment(request, context)).rejects.toMatchObject(refused);
    const id = await original();
    expect(await history(id)).toEqual([created]);

    const at = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_synthetic_other_money",
      created: at,
      type: answer.status === "succeeded" ? "payment_intent.succeeded" : "payment_intent.canceled",
      data: { object: { ...intent(id), object: "payment_intent", ...answer } },
    });
    const digest = createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex");
    await expect(
      services.processWebhook({ rawBody, signatureHeader: `t=${at},v1=${digest}` }, context),
    ).resolves.toMatchObject({ ignored: true, failure_class: "handler-failure" });

    const attention = [];
    for (let pass = 0; pass < 3; pass += 1) {
      await expireClaim();
      attention.push(...(await scan()).attention_items);
    }
    expect(attention).toEqual([
      expect.objectContaining({
        kind: "provider-operation",
        payment_id: id,
        reason: "Payment creation or wallet acknowledgement is unresolved after three reconciliation attempts.",
      }),
    ]);
    expect(await history(id)).toEqual([created]);
    await expectFundedHold(id);
    await expect(services.createAccountPayment(request, context)).rejects.toMatchObject(refused);
    await expect(
      services.createAccountPayment({ ...request, sourceReferenceId: "chk_synthetic_next" }, context),
    ).rejects.toMatchObject({ code: "active_payment_exists_for_order_set" });
    // Every send was the first one again, which the processor answers without charging twice.
    expect(new Set(posts.map(({ body, key }) => `${key} ${body}`)).size).toBe(1);
  });

  it.each(["alone", "after another payment started"] as const)("captures a declined payment %s", async (scenario) => {
    const failed = "payments.payment-failed";
    let declinedStatus = "requires_payment_method";
    const declinedIntent = () => Response.json({ id: "pi_syntheticCreation", status: declinedStatus });
    const { input, posts, services } = fixture({
      reply: (request) =>
        Response.json(
          intent(
            request.form.get("metadata[payment_id]")!,
            "processing",
            posts.length === 1 ? "pi_syntheticCreation" : "pi_syntheticNext",
          ),
        ),
      readIntent: declinedIntent,
      cancelIntent: () => {
        declinedStatus = "canceled";
        return declinedIntent();
      },
    });
    const reservations = async () =>
      (
        await pools.payments.query<{ payment_id: string; status: string }>(
          "SELECT payment_id, status FROM payments_payment_creation_reservations ORDER BY created_at, payment_id",
        )
      ).rows;
    const request = { ...(await input("0.00")), ...newCard };
    const { payment_id: id } = await services.createAccountPayment(request, context);
    await expect(services.processWebhook(signedDecline(id, "pi_syntheticCreation"), context)).resolves.toMatchObject({
      ignored: false,
    });
    await projectPayment(id);
    expect(await reservations()).toEqual([{ payment_id: id, status: "failed" }]);

    if (scenario === "alone") {
      await expect(services.processWebhook(signedCapture(id), context)).resolves.toMatchObject({ ignored: false });
      await projectPayment(id);
      expect(await history(id)).toEqual([created, attached, published, failed, captured]);
      expect(await reservations()).toEqual([{ payment_id: id, status: "active" }]);
      await expect(
        services.createAccountPayment({ ...request, sourceReferenceId: "chk_synthetic_next" }, context),
      ).rejects.toMatchObject({ code: "active_payment_exists_for_order_set" });
      expect(posts).toHaveLength(1);
      return;
    }

    const { payment_id: next } = await services.createAccountPayment(
      { ...request, sourceReferenceId: "chk_synthetic_next", confirmationTokenId: "ctoken_synthetic_next" },
      context,
    );
    expect(next).not.toBe(id);
    // The next payment closed the declined one, so the processor has nothing left to capture for it.
    expect(declinedStatus).toBe("canceled");
    await expect(services.processWebhook(signedCapture(id), context)).resolves.toMatchObject({
      ignored: true,
      failure_class: "handler-failure",
    });
    expect(await history(id)).toEqual([created, attached, published, failed, "payments.payment-cancelled"]);
    expect(await reservations()).toEqual([
      { payment_id: id, status: "failed" },
      { payment_id: next, status: "active" },
    ]);
  });

  describe("retrying a payment for the same orders", () => {
    const failed = "payments.payment-failed";
    const cancelled = "payments.payment-cancelled";
    type RetrySession = { status: string; payment_status: string; amount_total?: number; metadata: object };
    let sessions: Map<string, RetrySession>;
    beforeEach(() => {
      sessions = new Map();
    });
    const sessionReply = (id: string) =>
      sessions.has(id)
        ? Response.json({ id, object: "checkout.session", currency: "usd", ...sessions.get(id)! })
        : Response.json({ error: { type: "api_error" } }, { status: 500 });
    function nextSession(request: CreateRequest, count: number) {
      const id = `cs_synthetic_retry_${count}`;
      const metadata = { payment_id: request.form.get("metadata[payment_id]") };
      sessions.set(id, { status: "open", payment_status: "unpaid", metadata });
      return sessionReply(id);
    }
    function retrySession(id: string, expire: boolean) {
      if (expire) sessions.get(id)!.status = "expired";
      return sessionReply(id);
    }
    const endReservation = (id: string, status: "failed" | "released") =>
      pools.payments.query("UPDATE payments_payment_creation_reservations SET status = $2 WHERE payment_id = $1", [
        id,
        status,
      ]);
    async function decline(services: ReturnType<typeof fixture>["services"], id: string) {
      await services.commandHandler({
        streamId: `payments.payment-${id}`,
        context,
        command: {
          type: "RecordPaymentFailure",
          processorStatus: "requires_payment_method",
          failureCode: "card_declined",
          failureMessage: null,
          failedAt: new Date().toISOString(),
        },
      });
      await endReservation(id, "failed");
    }

    it.each(["shown", "not shown yet"] as const)("makes a new payment after each decline: %s", async (page) => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const ids: string[] = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        const { payment_id: id } = await services.recoverCheckoutPayment(request, context);
        expect(ids).not.toContain(id);
        ids.push(id);
        await expect(services.recoverCheckoutPayment(request, context)).resolves.toMatchObject({ payment_id: id });
        expect(posts).toHaveLength(attempt);
        await decline(services, id);
        if (page === "shown") await projectPayment(id);
        expect(await history(id)).toEqual([created, attached, published, failed]);
        expect((await paymentEvents(id))[0]?.payload).toMatchObject({ sourceContext: "checkout-recovery" });
      }
      for (const id of ids) await projectPayment(id);
      const { rows } = await pools.payments.query<{ payment_id: string }>(
        "SELECT payment_id FROM payments_payment_pages ORDER BY payment_id",
      );
      expect(rows.map((row) => row.payment_id)).toEqual([...ids].sort());
    });

    it("makes one payment when Retry is pressed twice at once", async () => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: first } = await services.recoverCheckoutPayment(request, context);
      await decline(services, first);
      const presses = await Promise.allSettled([
        services.recoverCheckoutPayment(request, context),
        services.recoverCheckoutPayment(request, context),
      ]);
      const answered = presses.flatMap((press) => (press.status === "fulfilled" ? [press.value.payment_id] : []));
      expect(answered.length).toBeGreaterThan(0);
      expect(new Set(answered).size).toBe(1);
      for (const press of presses)
        if (press.status === "rejected") expect(press.reason).toMatchObject({ code: "payment_creation_in_progress" });
      expect(answered[0]).not.toBe(first);
      await expect(services.recoverCheckoutPayment(request, context)).resolves.toMatchObject({
        payment_id: answered[0],
      });
      expect(posts).toHaveLength(2);
    });

    it("makes a new payment after the processor refused to make one", async () => {
      const { input, posts, services } = fixture({
        reply: (request) => (posts.length < 3 ? declined() : nextSession(request, posts.length)),
      });
      const request = await input("0.00");
      for (let attempt = 1; attempt < 3; attempt++) {
        await expect(services.recoverCheckoutPayment(request, context)).rejects.toMatchObject({
          code: "payment_creation_rejected",
        });
        expect(posts).toHaveLength(attempt);
      }
      await expect(services.recoverCheckoutPayment(request, context)).resolves.toMatchObject({
        status: "pending-confirmation",
      });
      expect(new Set(posts.map((post) => post.form.get("metadata[payment_id]"))).size).toBe(3);
    });

    it.each(["shown", "not shown yet"] as const)("makes a new payment after one was cancelled: %s", async (page) => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: first } = await services.recoverCheckoutPayment(request, context);
      await services.commandHandler({
        streamId: `payments.payment-${first}`,
        context,
        command: { type: "CancelPayment", cancelledAt: new Date().toISOString() },
      });
      await endReservation(first, "released");
      if (page === "shown") await projectPayment(first);
      const { payment_id: next } = await services.recoverCheckoutPayment(request, context);
      expect(next).not.toBe(first);
      // The payment page keeps one payment for each source.
      expect((await paymentEvents(next))[0]?.payload.sourceReferenceId).not.toBe(
        (await paymentEvents(first))[0]?.payload.sourceReferenceId,
      );
    });

    it("never replaces a payment whose creation is uncertain", async () => {
      const { input, posts, services } = fixture({
        reply: () => {
          throw new Error("synthetic lost Session response");
        },
      });
      const request = await input("0.00");
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(services.recoverCheckoutPayment(request, context)).rejects.toMatchObject({
          code: "payment_creation_in_progress",
        });
      expect(posts).toHaveLength(1);
      expect(await history(await original())).toEqual([created]);
    });

    it("finds a declined payment that was paid after all instead of making another", async () => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: id } = await services.recoverCheckoutPayment(request, context);
      await decline(services, id);
      await services.commandHandler({
        streamId: `payments.payment-${id}`,
        context,
        command: { type: "RecordPaymentCapture", processorStatus: "succeeded", capturedAt: new Date().toISOString() },
      });
      await expect(services.recoverCheckoutPayment(request, context)).resolves.toMatchObject({
        payment_id: id,
        status: "captured",
      });
      expect(posts).toHaveLength(1);
    });

    it.each([
      ["checkout-recovery", "shown"],
      ["checkout", "shown"],
      ["checkout", "not shown yet"],
    ])("closes a declined %s payment before making another: %s", async (from, page) => {
      const { input, posts, services } = fixture({
        reply: (request) => {
          for (const session of sessions.values()) expect(session.status).toBe("expired");
          return nextSession(request, posts.length);
        },
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: first } =
        from === "checkout"
          ? await services.createAccountPayment(request, context)
          : await services.recoverCheckoutPayment(request, context);
      await decline(services, first);
      if (page === "shown") await projectPayment(first);
      const { payment_id: next } = await services.recoverCheckoutPayment(request, context);
      expect(next).not.toBe(first);
      expect(posts).toHaveLength(2);
      expect(await history(first)).toEqual([created, attached, published, failed, cancelled]);
    });

    it.each(["checkout-recovery", "checkout"])("takes a declined %s payment that was paid since", async (from) => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const first =
        from === "checkout"
          ? await services.createAccountPayment(request, context)
          : await services.recoverCheckoutPayment(request, context);
      await decline(services, first.payment_id);
      await projectPayment(first.payment_id);
      Object.assign(sessions.get("cs_synthetic_retry_1")!, {
        status: "complete",
        payment_status: "paid",
        amount_total: Math.round(Number(first.processor_amount) * 100),
      });
      const retry = services.recoverCheckoutPayment(request, context);
      if (from === "checkout")
        await expect(retry).rejects.toMatchObject({ code: "active_payment_exists_for_order_set" });
      else await expect(retry).resolves.toMatchObject({ payment_id: first.payment_id, status: "captured" });
      expect(posts).toHaveLength(1);
      expect(await history(first.payment_id)).toEqual([created, attached, published, failed, captured]);
    });

    it.each(["declined", "paid since"])("settles a payment that was %s when its buyer pays again", async (now) => {
      const { input, posts, services } = fixture({
        reply: (request) => {
          for (const session of sessions.values()) expect(session.status).toBe("expired");
          return nextSession(request, posts.length);
        },
        retrySession,
      });
      const { sourceContext: _context, sourceReferenceId: _reference, ...request } = await input("0.00");
      const first = await services.createAccountPayment(request, context);
      await decline(services, first.payment_id);
      if (now === "paid since")
        Object.assign(sessions.get("cs_synthetic_retry_1")!, {
          status: "complete",
          payment_status: "paid",
          amount_total: Math.round(Number(first.processor_amount) * 100),
        });
      const next = await services.createAccountPayment(request, context);
      if (now === "declined") expect(next.payment_id).not.toBe(first.payment_id);
      else expect(next).toMatchObject({ payment_id: first.payment_id, status: "captured" });
      expect(posts).toHaveLength(now === "declined" ? 2 : 1);
      expect((await history(first.payment_id)).at(-1)).toBe(now === "declined" ? cancelled : captured);
    });

    it("closes a declined payment for a caller that names its own payment a retry", async () => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: first } = await services.createAccountPayment(request, context);
      await decline(services, first);
      const named = { ...request, sourceContext: "checkout-recovery", sourceReferenceId: "caller_chosen" };
      const { payment_id: next } = await services.createAccountPayment(named, context);
      expect(next).not.toBe(first);
      expect((await history(first)).at(-1)).toBe(cancelled);
    });

    it("sends no new card while the processor cannot say that a declined payment is over", async () => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: first } = await services.recoverCheckoutPayment(request, context);
      await decline(services, first);
      sessions.clear();
      await expect(services.createAccountPayment({ ...request, ...newCard }, context)).rejects.toMatchObject({
        code: "payment_start_ambiguous",
      });
      expect(posts).toHaveLength(1);
    });

    it.each([
      ["is still working on it", () => Object.assign(sessions.get("cs_synthetic_retry_1")!, { status: "complete" })],
      ["does not answer", () => sessions.clear()],
    ])("starts nothing while the processor %s", async (_case, change) => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: first } = await services.recoverCheckoutPayment(request, context);
      await decline(services, first);
      change();
      await expect(services.recoverCheckoutPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      expect(posts).toHaveLength(1);
      expect(await history(first)).toEqual([created, attached, published, failed]);
    });

    it("offers a new payment once the last one ended", async () => {
      const { input, posts, services } = fixture({
        reply: (request) => nextSession(request, posts.length),
        retrySession,
      });
      const request = await input("0.00");
      const { payment_id: id } = await services.recoverCheckoutPayment(request, context);
      await projectPayment(id);
      const open = await services.getCheckoutRecoveryOptions({ ...request, buyerUserId: "usr_1" });
      expect(open.recommended_action).toBe("use-existing-payment");
      await decline(services, id);
      await projectPayment(id);
      const ended = await services.getCheckoutRecoveryOptions({ ...request, buyerUserId: "usr_1" });
      expect(ended).toMatchObject({ can_recover: true, recommended_action: "start-payment" });
      expect(ended.recovery_reference_id).not.toBe(open.recovery_reference_id);
    });
  });

  it.each(["account", "guest"] as const)("payment-create-recipe-has-no-caller-text: %s", async (target) => {
    const { input, posts, services, scan } = fixture({
      reply: (request) => {
        if (posts.length === 1) throw new Error("synthetic lost Session response");
        return session(request);
      },
    });
    await expect(
      services.createAccountPayment(
        {
          ...(await input()),
          isGuestCheckout: target === "guest",
          returnUrlPath: "/synthetic-caller-marker",
          clientRiskContext: { ipAddress: "192.0.2.4", userAgent: "synthetic-caller-agent" },
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "payment_creation_in_progress" });
    const id = await original();
    expect(JSON.stringify(await paymentEvents(id))).not.toMatch(
      /synthetic-caller-marker|192\.0\.2\.4|synthetic-caller-agent/,
    );
    await expireClaim();
    await scan();
    expect(posts[1]?.body).toBe(posts[0]?.body);
    expect(posts[0]?.form.get("return_url")).toBe(
      `https://checkout.synthetic.test/${target === "guest" ? "checkout" : "account"}/payments/${id}`,
    );
  });

  it.each(["refresh", "remove", "revoke"] as const)("payment-create-saved-replay-is-pinned: %s", async (change) => {
    await saveInstrument();
    const { input, posts, services, scan } = fixture({
      reply: (request) => {
        if (posts.length === 1) throw new Error("synthetic lost saved reply");
        return Response.json(intent(request.form.get("metadata[payment_id]")!));
      },
    });
    await expect(services.createAccountPayment({ ...(await input()), ...saved }, context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    if (change === "revoke")
      await recordRevokedAgentGrant(pools.payments, {
        accountId,
        agentGrantId: "grant_synthetic_creation",
        revokedAt: new Date().toISOString(),
      });
    else
      await pools.payments.query(
        change === "remove"
          ? "UPDATE payments_saved_checkout_instruments SET readiness = 'removed', removed_at = NOW()"
          : "UPDATE payments_saved_checkout_instruments SET provider_reference = 'pm_synthetic_refresh', provider_customer_reference = 'cus_synthetic_refresh'",
      );
    await expireClaim();
    if (change === "refresh") {
      await scan();
      expect(posts[1]).toMatchObject({ body: posts[0]!.body, key: posts[0]!.key });
    } else {
      for (let count = 0; count < 3; count++) {
        const result = await scan();
        expect(result.attention).toBe(count === 2 ? 1 : 0);
      }
      expect(await history(await original())).toEqual([created]);
      expect(posts).toHaveLength(1);
    }
  });

  it.each(["ack-window", "worker-before-grant", "ack-deadline"] as const)(
    "payment-create-inline-dispatch-fence: %s",
    async (scenario) => {
      const grantCommit = interceptTransactions((sql) => sql.includes("SET inline_dispatched_at"), "pause-ack");
      const registry = createPostgresEvidenceWindowRegistration(pools.control);
      const lookup = barrier();
      const finishLookup = barrier();
      const { input, services, scan, posts } = fixture({
        db: scenario === "worker-before-grant" ? pools.payments : grantCommit.db,
        correlation: createEvidenceWindowCorrelation(registry),
        reply: (request) => Response.json(intent(request.form.get("metadata[payment_id]")!)),
        token: async () => {
          lookup.resolve();
          if (scenario === "worker-before-grant") await finishLookup.promise;
          return Response.json({ payment_method_preview: { type: "card" } });
        },
      });
      const request = { ...(await input()), ...newCard };
      const start = services.createAccountPayment(request, context);
      const outcome = expect(start).rejects.toMatchObject({ code: "payment_start_ambiguous" });
      let replacement: string | null = null;
      await (scenario === "worker-before-grant" ? lookup.promise : grantCommit.reached);
      let clock: ReturnType<typeof vi.spyOn> | undefined;
      try {
        if (scenario === "ack-window")
          await registry.open({ windowId: "a".repeat(32), retentionSeconds: windowRetentionSeconds });
        else if (scenario === "ack-deadline") {
          const { rows } = await pools.payments.query<{ claim_expires_at: Date }>(
            "SELECT claim_expires_at FROM payments_work_claims WHERE work_kind = 'payment-creation'",
          );
          clock = vi.spyOn(Date, "now").mockReturnValue(rows[0]!.claim_expires_at.getTime());
        } else {
          await expireClaim();
          await scan();
        }
        const again = services.createAccountPayment(
          { ...request, confirmationTokenId: "ctoken_synthetic_replacement" },
          context,
        );
        if (scenario === "worker-before-grant") {
          // The first request can no longer send, so its payment is over and the buyer pays with another one.
          finishLookup.resolve();
          replacement = (await again).payment_id;
        } else await expect(again).rejects.toMatchObject({ code: "payment_start_ambiguous" });
      } finally {
        finishLookup.resolve();
        grantCommit.resume();
      }
      try {
        await outcome;
      } finally {
        clock?.mockRestore();
      }
      const id = await original();
      expect(posts.map((post) => post.form.get("metadata[payment_id]"))).toEqual(replacement ? [replacement] : []);
      expect(replacement).not.toBe(id);
      expect(await history(id)).toEqual(replacement ? [created, rejected] : [created]);
      expect(await hold(id)).toMatchObject({ status: replacement ? "released" : "active", expires_at: null });
      const { rows } = await pools.payments.query(
        "SELECT inline_dispatched_at FROM payments_provider_operations WHERE payment_id = $1",
        [id],
      );
      expect(Boolean(rows[0]?.inline_dispatched_at)).toBe(scenario !== "worker-before-grant");
    },
  );

  it("payment-create-inline-dispatch-fence: a known window refuses before reservation or preflight", async () => {
    const registry = createPostgresEvidenceWindowRegistration(pools.control);
    await registry.open({ windowId: "a".repeat(32), retentionSeconds: windowRetentionSeconds });
    const { input, services, posts, fetch } = fixture({ correlation: createEvidenceWindowCorrelation(registry) });
    await expect(services.createAccountPayment({ ...(await input()), ...newCard }, context)).rejects.toMatchObject({
      code: "unsafe-material",
    });
    expect((await pools.payments.query("SELECT payment_id FROM payments_payment_creation_reservations")).rows).toEqual(
      [],
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });

  it.each(["lost-reply", "wrong-metadata", "missing-metadata", "failed-intent", "declined", "3ds"] as const)(
    "payment-create-inline-response-loss: mounted Pay with %s",
    async (scenario) => {
      const transportEntered = barrier();
      const finishTransport = barrier();
      const { input, services, scan, posts } = fixture({
        reply: async (request) => {
          if (scenario === "lost-reply") {
            transportEntered.resolve();
            await finishTransport.promise;
            throw new Error("synthetic accepted, reply lost");
          }
          if (scenario === "declined") return declined();
          const id = request.form.get("metadata[payment_id]")!;
          const body = intent(
            scenario === "wrong-metadata" ? "pay_synthetic_wrong" : id,
            scenario === "failed-intent" ? "requires_payment_method" : "requires_action",
          );
          return Response.json(scenario === "missing-metadata" ? { ...body, metadata: undefined } : body);
        },
      });
      const paymentInput = await input();
      payThroughPayments.mockImplementation(async (...args: unknown[]) => {
        const inline = args[11] as typeof newCard;
        try {
          return await services.createAccountPayment({ ...paymentInput, ...inline }, context);
        } catch (error) {
          // Checkout hears of it from the Payments API, whose route answers 409.
          const { code, message } = error as Error & { code?: string };
          throw code === "payment_start_ambiguous" ? new PaymentsApiError(409, { error: { code, message } }) : error;
        }
      });
      const row: CheckoutSessionRow = {
        session_id: source.sourceReferenceId,
        buyer_account_id: accountId,
        source_type: "cart",
        order_ids: [orderId],
        order_write_commit_positions: [],
        lines: [],
        checkout_reservations: [],
        shipping_option: "standard",
        optimization_goal: "lowest-total",
        payment_id: null,
        fulfillment_preview_revision: null,
        fulfillment_preview_snapshot: null,
        shipping_address_id: null,
        shipping_address: null,
        submitted_offer_id: null,
        handoff_expires_at: null,
        created_at: "2026-12-09T00:00:00Z",
        updated_at: "2026-12-09T00:00:00Z",
      };
      const recordPaymentStarted = vi.fn(async ({ paymentId }: { paymentId: string }) => ({
        session: { ...row, payment_id: paymentId },
      }));
      const checkout = {
        getSession: async () => row,
        getConfirmationBinding: async () => null,
        resumeOrderCartCleanup: async () => ({ session: row }),
        recordPaymentStarted,
      } as unknown as CheckoutSessionServices;
      const app = new Hono<CheckoutApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_synthetic_creation",
          membershipId: "mbr_synthetic_creation",
          accountId,
          userId: context.audit.performedByUserId,
          tenantId: context.tenantId,
          roleKey: "owner",
          permissions: ["orders.view", "orders.manage"],
        });
        c.set("context", context);
        await next();
      });
      app.route("/account", createAccountCheckoutSessionRoutes(checkout));
      const confirm = async (confirmationTokenId: string) =>
        app.request(`/account/checkout-sessions/${source.sourceReferenceId}/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            paymentMethodCategory: "card",
            confirmationTokenId,
            requestedBalanceCreditAmount: paymentInput.requestedBalanceCreditAmount,
            marketplaceCheckoutFeeQuoteFingerprint: paymentInput.marketplaceCheckoutFeeQuoteFingerprint,
          }),
        });
      const first = confirm(newCard.confirmationTokenId);
      if (scenario === "lost-reply") {
        await Promise.race([
          transportEntered.promise,
          first.then((response) => {
            throw new Error(`Pay returned ${response.status} before synthetic transport`);
          }),
        ]);
        try {
          const retry = await confirm("ctoken_synthetic_replacement");
          expect(retry.status).toBe(409);
          await expireClaim();
          await scan();
        } finally {
          finishTransport.resolve();
        }
      }
      const response = await first;
      const id = await original();
      expect(posts).toHaveLength(1);
      if (scenario === "3ds") {
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          payment_id: id,
          status: "confirmed",
          payment_authentication_url: "https://3ds.synthetic.test/challenge",
        });
        expect(recordPaymentStarted).toHaveBeenCalledOnce();
        expect(await history(id)).toEqual([created, attached, published]);
        return;
      }
      if (scenario === "failed-intent" || scenario === "declined") {
        // The buyer goes to the payment, which says it failed and offers another try.
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({ payment_id: id, status: "confirmed" });
        expect(body).not.toHaveProperty("payment_authentication_url");
        expect(recordPaymentStarted).toHaveBeenCalledOnce();
        expect(await history(id)).toEqual([created, attached, published, "payments.payment-failed"]);
        return;
      }
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: { code: "payment_start_ambiguous", message: expect.any(String) },
      });
      expect(recordPaymentStarted).not.toHaveBeenCalled();
      expect(await history(id)).toEqual([created]);
      expect(await hold(id)).toMatchObject({ status: "active", expires_at: null });
      expect(JSON.stringify(await paymentEvents(id))).not.toContain("ctoken_");
      await expireClaim();
      await Promise.all([scan(), services.processWebhook(signedCapture(id), context)]);
      expect(await history(id)).toEqual([created, attached, published, captured]);
      await deliverCaptureToWallet(id);
      await deliverCaptureToWallet(id);
      expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-captured" });
    },
  );

  describe("when the card token cannot be read", () => {
    const unreadable = (fault: "dropped connection" | "server error") => {
      if (fault === "dropped connection") throw new TypeError("synthetic dropped connection");
      return Response.json({}, { status: 503 });
    };

    it.each([
      ["dropped connection", "shown"],
      ["dropped connection", "not shown yet"],
      ["server error", "shown"],
      ["server error", "not shown yet"],
    ] as const)("lets the buyer pay again in the same checkout: %s, page %s", async (fault, page) => {
      let readable = false;
      const { input, services, posts } = fixture({
        token: () => (readable ? Response.json({ payment_method_preview: { type: "card" } }) : unreadable(fault)),
        reply: (request) => Response.json(intent(request.form.get("metadata[payment_id]")!)),
      });
      const request = { ...(await input()), ...newCard };
      const start = () => services.getCheckoutPaymentStart(source.sourceReferenceId, accountId);
      const refused: string[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
          code: "payment_creation_rejected",
        });
        const { rows } = await pools.payments.query<{ payment_id: string }>(
          "SELECT payment_id FROM payments_payment_creation_reservations WHERE payment_id <> ALL($1::text[])",
          [refused],
        );
        const id = rows[0]!.payment_id;
        refused.push(id);
        expect(await history(id)).toEqual([created, rejected]);
        expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-failed" });
        if (page === "shown") await projectPayment(id);
        await expect(start()).resolves.toEqual({ state: "not-started" });
      }
      expect(posts).toHaveLength(0);

      readable = true;
      const paid = await services.createAccountPayment(
        { ...request, confirmationTokenId: "ctoken_synthetic_replacement" },
        context,
      );
      expect(refused).not.toContain(paid.payment_id);
      expect(posts.map((post) => post.form.get("metadata[payment_id]"))).toEqual([paid.payment_id]);
      for (const id of [...refused, paid.payment_id]) await projectPayment(id);
      await expect(start()).resolves.toEqual({ state: "recorded", paymentId: paid.payment_id });
      // The payment page keeps one payment for each source, so all three need a name of their own.
      const { rows } = await pools.payments.query("SELECT payment_id FROM payments_payment_pages");
      expect(rows).toHaveLength(3);
      // Pressing Pay again finds the payment instead of making another one.
      await expect(services.createAccountPayment(request, context)).resolves.toMatchObject({
        payment_id: paid.payment_id,
      });
      expect(posts).toHaveLength(1);
    });

    it("ends the payment for the order's deadline when the request that made it stopped", async () => {
      const lookup = barrier();
      const { input, services, posts, scan } = fixture({
        token: () => {
          lookup.resolve();
          return new Promise<Response>(() => undefined);
        },
      });
      void services.createAccountPayment({ ...(await input()), ...newCard }, context).catch(() => undefined);
      await lookup.promise;
      const id = await original();
      await projectPayment(id);
      const atDeadline = () =>
        services.reconcileOrderPaymentBeforeDeadline({ orderId, buyerAccountId: accountId }, context);
      await scan();
      expect(await history(id)).toEqual([created]);
      await expect(atDeadline()).rejects.toThrow("not yet verifiable");

      await expireClaim();
      expect((await scan()).attention).toBe(0);
      expect(await history(id)).toEqual([created, rejected]);
      expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-failed" });
      await expect(atDeadline()).resolves.toBe("not-captured");
      expect(posts).toHaveLength(0);
    });
  });

  it("ends a new card's payment when the processor refuses the request as invalid, so the buyer can pay again", async () => {
    const refusal = {
      type: "invalid_request_error",
      message:
        "Stripe Elements collected payment details using allowed_payment_method_types, but the PaymentIntent or SetupIntent uses automatic payment methods.",
    };
    const { input, services, posts } = fixture({
      reply: (request) =>
        posts.length === 1
          ? Response.json({ error: refusal }, { status: 400 })
          : Response.json(intent(request.form.get("metadata[payment_id]")!)),
    });
    const request = { ...(await input()), ...newCard };
    await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
      code: "payment_creation_rejected",
    });
    const id = await original();
    expect(await history(id)).toEqual([created, rejected]);
    expect(await hold(id)).toMatchObject({ status: "released" });
    await projectPayment(id);

    const again = { ...request, ...(await input()), confirmationTokenId: "ctoken_synthetic_replacement" };
    const { payment_id: next } = await services.createAccountPayment(again, context);
    expect(next).not.toBe(id);
    expect(posts).toHaveLength(2);
    expect(await history(next)).toEqual([created, attached, published]);
  });

  it.each([
    ["a reused key", { type: "idempotency_error" }],
    ["no reason", undefined],
    ["a payment", { type: "invalid_request_error", payment_intent: { id: "pi_syntheticCreation" } }],
  ])("keeps a new card's payment open when the processor's 400 names %s", async (_case, error) => {
    const { input, services } = fixture({ reply: () => Response.json({ error }, { status: 400 }) });
    await expect(services.createAccountPayment({ ...(await input()), ...newCard }, context)).rejects.toMatchObject({
      code: "payment_start_ambiguous",
    });
    const id = await original();
    expect(await history(id)).toEqual([created]);
    expect(await hold(id)).toMatchObject({ status: "active" });
  });

  describe("when the processor refuses the request of a method that can be sent again", () => {
    const refusal = {
      type: "invalid_request_error",
      message:
        "The PaymentMethod provided (us_bank_account) is not allowed for this PaymentIntent. Synthetic remaining text.",
    };
    const refused = (error: object | undefined = refusal) => Response.json({ error }, { status: 400 });
    const lost = () => {
      throw new Error("synthetic lost reply");
    };
    const paidFor = (request: CreateRequest) => Response.json(intent(request.form.get("metadata[payment_id]")!));

    /** Runs the scheduled check when the request that made the payment can no longer be on its way. */
    async function scanLater(scan: ReturnType<typeof fixture>["scan"]) {
      await expireClaim();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 100_000);
      try {
        await scan();
      } finally {
        clock.mockRestore();
      }
    }
    async function startSaved(options: Parameters<typeof fixture>[0]) {
      await saveInstrument("bank-account");
      const mounted = fixture(options);
      const request = { ...(await mounted.input("10.00", "bank-account")), ...saved };
      return { ...mounted, request };
    }
    async function expectOpen(id: string) {
      expect(await history(id)).toEqual([created]);
      expect(await hold(id)).toMatchObject({ status: "active" });
    }
    async function expectEnded(id: string) {
      expect(await history(id)).toEqual([created, rejected]);
      expect(await hold(id)).toMatchObject({ status: "released", release_reason: "payment-failed" });
    }

    it("pays with a saved bank account by naming its type", async () => {
      const { services, posts, request } = await startSaved({ reply: paidFor });
      await expect(services.createAccountPayment(request, context)).resolves.toMatchObject({
        status: "pending-confirmation",
      });
      expect([...posts[0]!.form].filter(([name]) => name.includes("payment_method_types"))).toEqual([
        ["allowed_payment_method_types[0]", "us_bank_account"],
      ]);
      expect(await history(await original())).toEqual([created, attached, published]);
    });

    it.each(["saved", "session"] as const)(
      "ends the %s payment at once, so the buyer can pay for the order another way",
      async (branch) => {
        const mounted = await startSaved({
          reply: (request) => (mounted.posts.length === 1 ? refused() : paidFor(request)),
        });
        const { services, posts, input, request } = mounted;
        const { savedCheckoutInstrumentId, ...unsaved } = request;
        await expect(
          services.createAccountPayment(branch === "saved" ? request : unsaved, context),
        ).rejects.toMatchObject({ code: "payment_creation_rejected" });
        const id = await original();
        await expectEnded(id);
        await projectPayment(id);
        await expect(services.getCheckoutPaymentStart(source.sourceReferenceId, accountId)).resolves.toEqual({
          state: "not-started",
        });

        const card = { ...(await input()), ...newCard };
        const { payment_id: next } = await services.createAccountPayment(card, context);
        expect(next).not.toBe(id);
        expect(posts).toHaveLength(2);
        expect(await history(next)).toEqual([created, attached, published]);
      },
    );

    it("lets the buyer pay from their purchases after the refusal", async () => {
      const mounted = await startSaved({
        reply: (request) => (mounted.posts.length === 1 ? refused() : session(request)),
      });
      const { services, input, request } = mounted;
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_rejected",
      });
      await expect(services.recoverCheckoutPayment(await input(), context)).resolves.toMatchObject({
        status: "pending-confirmation",
        payment_method_category: "card",
      });
    });

    it.each([
      ["a reused key", { type: "idempotency_error" }],
      ["no reason", undefined],
      ["a payment", { type: "invalid_request_error", payment_intent: { id: "pi_syntheticCreation" } }],
    ])("keeps the payment open when the 400 names %s, until the processor says it holds none", async (_case, error) => {
      const { services, posts, scan, request } = await startSaved({
        reply: () => Response.json({ error }, { status: 400 }),
      });
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      await scanLater(scan);
      await expectOpen(id);
      expect(posts).toHaveLength(1);

      await pools.payments.query(
        "UPDATE payments_provider_operations SET creation_replay_blocked_at = creation_replay_blocked_at - interval '2 hours' WHERE payment_id = $1",
        [id],
      );
      await scanLater(scan);
      await expectEnded(id);
      expect(posts).toHaveLength(1);
    });

    it("looks for the payment before it ends one whose first request got no answer", async () => {
      const lookup = vi.fn(() => Response.json({ data: [] }));
      const mounted = await startSaved({ reply: () => (mounted.posts.length === 1 ? lost() : refused()), lookup });
      const { services, posts, scan, request } = mounted;
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      await scanLater(scan);
      expect(posts).toHaveLength(2);
      expect(posts[1]).toMatchObject({ body: posts[0]!.body, key: posts[0]!.key });
      expect(lookup).toHaveBeenCalledOnce();
      await expectEnded(id);
    });

    it("attaches the payment the first request made, though the same request is refused now", async () => {
      const mounted = await startSaved({
        reply: () => (mounted.posts.length === 1 ? lost() : refused()),
        lookup: () => Response.json({ data: [intent(mounted.posts[0]!.form.get("metadata[payment_id]")!)] }),
      });
      const { services, scan, request } = mounted;
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      await scanLater(scan);
      const id = await original();
      expect(await history(id)).toEqual([created, attached, published]);
      expect(await hold(id)).toMatchObject({ status: "active" });
    });

    it("keeps the payment open while the processor cannot say whether it holds one", async () => {
      let readable = false;
      const mounted = await startSaved({
        reply: () => (mounted.posts.length === 1 ? lost() : refused()),
        lookup: () => (readable ? Response.json({ data: [] }) : Response.json({}, { status: 503 })),
      });
      const { services, posts, scan, request } = mounted;
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      const id = await original();
      await scanLater(scan);
      await expectOpen(id);
      readable = true;
      await scanLater(scan);
      await expectOpen(id);
      await pools.payments.query(
        "UPDATE payments_provider_operations SET creation_replay_blocked_at = creation_replay_blocked_at - interval '2 hours' WHERE payment_id = $1",
        [id],
      );
      await scanLater(scan);
      await expectEnded(id);
      expect(posts).toHaveLength(2);
    });

    it("keeps the payment open while its first request can still be on its way", async () => {
      const sent = barrier();
      const answer = barrier<Response>();
      const mounted = await startSaved({
        reply: () => {
          if (mounted.posts.length > 1) return refused();
          sent.resolve();
          return answer.promise;
        },
      });
      const { services, posts, scan, request } = mounted;
      const start = expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      await sent.promise;
      const id = await original();
      try {
        await expireClaim();
        await scan();
        expect(posts).toHaveLength(2);
        await expectOpen(id);
      } finally {
        answer.resolve(refused());
      }
      // The scheduled check took the payment over, so this answer is no longer the only one.
      await start;
      await expectOpen(id);
    });
  });

  it.each(["committed", "rollback", "lost-ack"] as const)(
    "payment-create-inline-proven-no-send: %s owner failure",
    async (scenario) => {
      const fault =
        scenario === "committed"
          ? null
          : interceptTransactions(
              (sql, params) => sql.includes("event_store_events") && JSON.stringify(params)?.includes(rejected),
              scenario,
            );
      const port = wallet();
      const release = vi.fn(port.releaseSpendHold);
      const { input, services, posts, scan } = fixture({
        db: fault?.db,
        token: () => Response.json({ payment_method_preview: { type: "us_bank_account" } }),
        balanceCreditResolver: { ...port, releaseSpendHold: release },
      });
      await expect(services.createAccountPayment({ ...(await input()), ...newCard }, context)).rejects.toMatchObject({
        code: scenario === "committed" ? "payment_creation_rejected" : "payment_start_ambiguous",
      });
      expect(release).toHaveBeenCalledTimes(scenario === "committed" ? 1 : 0);
      const id = await original();
      expect(await history(id)).toEqual(scenario === "rollback" ? [created] : [created, rejected]);
      if (scenario !== "rollback") {
        await projectPayment(id);
        await expect(services.getAccountPayment(id, accountId)).resolves.toMatchObject({
          status: "failed",
          processor_payment_kind: null,
          processor_payment_reference: null,
        });
      }
      await expireClaim();
      await scan();
      expect(await history(id)).toEqual([created, rejected]);
      expect(release).toHaveBeenCalledTimes(1);
      expect(posts).toHaveLength(0);
    },
  );
});
