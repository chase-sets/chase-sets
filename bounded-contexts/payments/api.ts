import { Hono } from "hono";
import { createRefundOperatorRoutes } from "./features/refunds/api/route";
import { createWalletFundingRoutes } from "./features/wallet-funding/api/route";
import type { PaymentServices } from "./features/payments/api/runtime";
import type { PaymentsServices } from "./support/runtime-support/services";
import {
  createAccountPaymentRoutes,
  createPaymentProviderModeRoutes,
  type PaymentsApiEnv,
} from "./features/payments/api/route";

export function buildPaymentsApi(services: PaymentServices | PaymentsServices) {
  const app = new Hono<PaymentsApiEnv>();
  const paymentServices = "payments" in services ? services.payments : services;
  // Wallet funding mounts first only when its services exist, so it stays out of the chained client schema.
  if ("walletFunding" in services) app.route("/account", createWalletFundingRoutes(services.walletFunding));
  // Operator actions mount the same way and are reached only by an actor holding the operator capability.
  if ("refunds" in services) app.route("/admin", createRefundOperatorRoutes(services.refunds));

  return app
    .route(
      "/",
      createPaymentProviderModeRoutes(
        "providerModeObservation" in services ? services.providerModeObservation : undefined,
      ),
    )
    .route(
      "/account",
      createAccountPaymentRoutes(paymentServices, "publicConfig" in services ? services.publicConfig : undefined),
    );
}
