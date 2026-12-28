import type { CommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { CompleteStreamReader } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type {
  ChannelConnectionIdentityReader,
  EconomicsProviderRegistry,
  ResolveEconomicsRequest,
} from "../domain/contracts";
import { economicsPolicy, toResolvedEconomicsPolicy, type ResolvedEconomicsPolicy } from "../domain/policy";
import { createEconomicsProviderRegistry } from "../domain/provider-registry";
import type { EconomicsResolution, EconomicsResolver } from "../domain/resolution";
import { createNativeMarketplaceEconomicsProvider } from "../integrations/native-commercial-terms/provider";
import { createRecordedTermsEconomicsProvider } from "../integrations/native-commercial-terms/recorded-terms-provider";
import { createPostgresEconomicsEvidenceReader } from "../read-model/evidence-queries";
import {
  createEconomicsOverrideRuntime,
  loadEconomicsOverridesAt,
  type EconomicsOverrideRuntime,
} from "./override-runtime";
import { createEconomicsRuntime } from "./runtime";

/** A transaction the caller already holds on the Pricing pool, with its event stream reader. */
export type EconomicsTransactionReads = CompleteStreamReader & Readonly<{ db: PgQueryable }>;

export type EconomicsServices = EconomicsResolver &
  Readonly<{
    overrides: EconomicsOverrideRuntime;
    providers: EconomicsProviderRegistry;
    /**
     * For a price that can wait. Fails with `TermsNotRecordedError` while Commercial Terms has no record of what the
     * seller is charged, where `resolve` answers without it.
     */
    resolveFromRecordedTerms: EconomicsResolver["resolve"];
    /**
     * Resolves inside the caller's Pricing transaction. The Economics policy, evidence and override history are read
     * through it, at its snapshot, so no read checks out a second client from the Pricing pool while the transaction
     * holds one. The policy is read fresh rather than from the runtime cache. Host ports read their own contexts.
     */
    resolveInTransaction: (
      reads: EconomicsTransactionReads,
      request: ResolveEconomicsRequest,
    ) => Promise<EconomicsResolution>;
  }>;

export function createEconomicsServices(
  deps: Readonly<{
    eventStore: EventStore;
    db: PgQueryable;
    policies: PolicyRuntime;
    commercialTermsResolver: CommercialTermsResolver;
    channelConnectionIdentityReader: ChannelConnectionIdentityReader;
  }>,
): EconomicsServices {
  if (
    typeof deps?.commercialTermsResolver?.resolveListingTerms !== "function" ||
    typeof deps?.channelConnectionIdentityReader?.resolve !== "function"
  ) {
    throw new Error("Pricing Economics requires Commercial Terms and Channel Connection host ports.");
  }
  const providers = createEconomicsProviderRegistry();
  const overrides = createEconomicsOverrideRuntime({ eventStore: deps.eventStore, db: deps.db });
  const runtime = (
    db: PgQueryable,
    loadAt: EconomicsOverrideRuntime["loadAt"],
    resolvePolicy: (effectiveAt: string) => Promise<ResolvedEconomicsPolicy>,
    createProvider:
      | typeof createNativeMarketplaceEconomicsProvider
      | typeof createRecordedTermsEconomicsProvider = createNativeMarketplaceEconomicsProvider,
  ) =>
    createEconomicsRuntime({
      channelConnectionIdentityReader: deps.channelConnectionIdentityReader,
      nativeMarketplaceProvider: createProvider({
        commercialTermsResolver: deps.commercialTermsResolver,
        resolvePolicy,
      }),
      providerRegistry: providers,
      evidenceReader: createPostgresEconomicsEvidenceReader(db),
      overrides: { loadAt },
      resolvePolicy,
    });
  const resolvePolicy = async (effectiveAt: string) =>
    toResolvedEconomicsPolicy(await deps.policies.resolvePolicy(economicsPolicy, { at: effectiveAt }));
  const resolver = runtime(deps.db, overrides.loadAt, resolvePolicy);
  const recorded = runtime(deps.db, overrides.loadAt, resolvePolicy, createRecordedTermsEconomicsProvider);

  return {
    resolve: resolver.resolve,
    resolveFromRecordedTerms: recorded.resolve,
    overrides,
    providers,
    resolveInTransaction: (reads, request) =>
      runtime(
        reads.db,
        (key, effectiveAt) => loadEconomicsOverridesAt(reads, key, effectiveAt),
        async (effectiveAt) =>
          toResolvedEconomicsPolicy(
            await createPolicyResolver({ db: reads.db }).resolvePolicy(economicsPolicy, { at: effectiveAt }),
          ),
      ).resolve(request),
  };
}
