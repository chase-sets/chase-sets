import type { BcSeedOptions, EnvironmentDataProfile } from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { identitySeedIds } from "@chase-sets/identity-seed";
import { buildCreatePolicyDocumentCommand } from "@chase-sets/platform-policy/commands";
import { commercialTermsSeedIds } from "../seed-support/ids";
import { createCommercialTermsServices, type CommercialTermsServices } from "./services";
import { agreementStreamId } from "./policy-runtime";
import {
  CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE,
  checkoutProcessingFeePolicy,
} from "../../features/checkout-processing-fee/domain/policy";
import { commercialTermsAgreementPolicy } from "./terms-policy";
import { DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS } from "./common";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import {
  MARKETPLACE_SALES_FEE_SCHEDULE_LAUNCH_POLICY_VALUE,
  marketplaceSalesFeeSchedulePolicy,
} from "../../features/marketplace-sales-fee/domain/policy";

function createSeedContext() {
  return {
    tenantId: "tnt_identity" as TenantId,
    audit: {
      performedByUserId: identitySeedIds.support.userId as UserId,
      forAccountId: identitySeedIds.demo.accountId as AccountId,
    },
  };
}

export async function seedCommercialTermsDatabase(
  pool: PgTransactionalPool,
  _services?: unknown,
  options?: BcSeedOptions,
) {
  const services = createCommercialTermsServices(pool);
  const shouldSeedCritical = profileEnabled(options, "critical-bootstrap");
  const shouldSeedScenario = profileEnabled(options, "scenario-seed");

  if (!shouldSeedCritical && !shouldSeedScenario) {
    console.log("Commercial Terms seed skipped for selected data profiles.");
    return;
  }

  const context = createSeedContext();
  const effectiveFrom = "2026-01-01T00:00:00.000Z";

  if (shouldSeedCritical) {
    await reconcileCriticalCommercialTermsPolicies(services, context);
  }

  if (
    shouldSeedScenario &&
    !(await policyDocumentExistsById(services.db, commercialTermsSeedIds.agreements.sellerOverride))
  ) {
    const definition = commercialTermsAgreementPolicy(identitySeedIds.demo.accountId);
    const command = buildCreatePolicyDocumentCommand(definition, {
      documentId: commercialTermsSeedIds.agreements.sellerOverride,
      value: {
        label: "Chase Sets Seller Agreement",
        accountId: identitySeedIds.demo.accountId,
        marketplaceSalesFeePercentageBps: 700,
        marketplaceSalesFeeFixedAmount: "0.05",
        shippingAllowancePercentageBps: DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS,
      },
      status: "active",
      effectiveFrom,
      effectiveUntil: null,
      actorUserId: identitySeedIds.support.userId,
    });
    await services.policies.commandHandler({
      streamId: agreementStreamId(commercialTermsSeedIds.agreements.sellerOverride),
      command,
      context,
    });
  }
}

export async function reconcileCommercialTermsBootstrapState(
  pool: PgTransactionalPool,
  services?: CommercialTermsServices,
  options?: BcSeedOptions,
) {
  if (!profileEnabled(options, "critical-bootstrap")) {
    return;
  }

  await reconcileCriticalCommercialTermsPolicies(services ?? createCommercialTermsServices(pool), createSeedContext());
}

async function reconcileCriticalCommercialTermsPolicies(
  services: ReturnType<typeof createCommercialTermsServices>,
  context: ReturnType<typeof createSeedContext>,
) {
  await services.policies.createFirstPolicyDocument(
    marketplaceSalesFeeSchedulePolicy,
    {
      value: MARKETPLACE_SALES_FEE_SCHEDULE_LAUNCH_POLICY_VALUE,
      effectiveFrom: "2026-07-03T00:00:00.000Z",
      effectiveUntil: null,
      actorUserId: identitySeedIds.support.userId,
    },
    context,
  );
  // The launch values are the ones Payments falls back to without a document.
  await services.policies.createFirstPolicyDocument(
    checkoutProcessingFeePolicy,
    {
      value: CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE,
      effectiveFrom: "2026-05-03T00:00:00.000Z",
      effectiveUntil: null,
      actorUserId: identitySeedIds.support.userId,
    },
    context,
  );
}

function profileEnabled(options: BcSeedOptions | undefined, profile: "critical-bootstrap" | "scenario-seed") {
  const defaultProfiles: readonly EnvironmentDataProfile[] = [
    "critical-bootstrap",
    "catalog-integration-bootstrap",
    "scenario-seed",
  ];

  return (options?.enabledDataProfiles ?? defaultProfiles).includes(profile);
}

async function policyDocumentExistsById(db: Pick<PgTransactionalPool, "query">, documentId: string): Promise<boolean> {
  return rowExists(db, "SELECT 1 FROM platform_policy_documents WHERE document_id = $1 LIMIT 1", [documentId]);
}

async function rowExists(
  db: Pick<PgTransactionalPool, "query">,
  sql: string,
  params: readonly unknown[],
): Promise<boolean> {
  try {
    const existing = await db.query(sql, params);
    return existing.rows.length > 0;
  } catch {
    return false;
  }
}
