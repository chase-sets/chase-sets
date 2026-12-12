import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// An explicit installed checkout must match the incumbent source closure and lockfile.
export async function loadIncumbent(root) {
  if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
  const load = (file) =>
    import((root ? pathToFileURL(join(root, file)) : new URL(`../../../../${file}`, import.meta.url)).href);
  const commercial = "bounded-contexts/commercial-terms";
  const settlement = "bounded-contexts/settlement";
  const operations = "bounded-contexts/platform-operations";
  const [
    { createCommercialTermsPublicPolicySources },
    { createSettlementPublicPolicySources },
    { createPlatformOperationsPublicPolicySources },
    { marketplaceSalesFeeSchedulePolicy: marketplace },
    { checkoutProcessingFeePolicy: checkout },
    { settlementClearancePolicy: clearance },
    { settlementPayoutBoundsPolicy: bounds, settlementPayoutFeePolicy: fee },
    { rateLimitPolicy: limits },
    { supportDeadlinePublicPolicy: deadlines },
    { createPublicPolicyValuesRuntime, createPublicPolicyValuesRoutes },
    { errorHandler },
  ] = await Promise.all([
    ...[commercial, settlement, operations].map((owner) =>
      load(`${owner}/support/runtime-support/public-policy-sources.ts`),
    ),
    load(`${commercial}/features/marketplace-sales-fee/domain/policy.ts`),
    load(`${commercial}/features/checkout-processing-fee/domain/policy.ts`),
    load(`${settlement}/features/wallets/domain/clearance-policy.ts`),
    load(`${settlement}/features/payouts/domain/payout-policy.ts`),
    load(`${operations}/features/rate-limit-policy/domain/rate-limit-policy.ts`),
    load(`${operations}/features/support-requests/domain/support-deadline-policy.ts`),
    load("bounded-contexts/public-presence/features/help/api/public-policy-values.ts"),
    load("infrastructure/platform-runtime/error-handler.ts"),
  ]);
  const owners = {
    commercial: { bind: createCommercialTermsPublicPolicySources, policies: [marketplace, checkout] },
    settlement: { bind: createSettlementPublicPolicySources, policies: [clearance, bounds, fee] },
    operations: { bind: createPlatformOperationsPublicPolicySources, policies: [limits, deadlines] },
  };
  const definitions = Object.values(owners).flatMap(({ policies }) => policies);
  const home = Object.fromEntries(
    Object.entries(owners).flatMap(([owner, { policies }]) => policies.map(({ policyKey }) => [policyKey, owner])),
  );
  function mount(sources, at) {
    const runtime = createPublicPolicyValuesRuntime(sources);
    const routes = createPublicPolicyValuesRoutes({ read: () => runtime.read(at) });
    return new routes.constructor().route("/api/public-presence", routes).onError(errorHandler);
  }
  return { marketplace, checkout, clearance, bounds, fee, limits, deadlines, owners, definitions, home, load, mount };
}
