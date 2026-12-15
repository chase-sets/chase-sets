import { createHash, randomUUID } from "node:crypto";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  PostageLabelProviderError,
  PostageRateChangedError,
  type PostageLabelProvider,
  type PurchasedPostageLabel,
} from "@chase-sets/postage-labels";
import type {
  ClaimedPostageOperation,
  PostageOperationAuthority,
  reservePostageOperation,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";
import {
  channelLabelPlan,
  packageKeyDigest,
  packageState,
  postageBatchId,
  postageDigest,
  type ChannelLabelPlan,
  type ChannelPostageService,
  type NotBoughtReason,
} from "../domain/postage";
import type { ChannelRecordEntry } from "../read-model/pick-orders";
import type { PickAccess } from "../read-model/pick-queue";
import { t } from "../ui/localization/translator";
import type {
  ChannelLabelFunding,
  LabelFundingHold,
  PostageBatch,
  PostageBatchPackage,
  PostageConfirmation,
  PostageExclusion,
  PostageNotice,
  PostagePackageView,
  PostagePreview,
} from "./postage-contract";

/** The durable purchase ledger, one operation per package and label target. */
export type PostageOperations = Readonly<{
  reserve: (input: Parameters<typeof reservePostageOperation>[1]) => ReturnType<typeof reservePostageOperation>;
  claimReserved: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  claimFinalization: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  claimAmbiguous: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  transition: (input: Parameters<typeof transitionPostageOperation>[1]) => Promise<PostageOperationAuthority | null>;
  expireInvoking: (operationId: string, tenantId: string) => Promise<PostageOperationAuthority | null>;
  byDigests: (
    input: Readonly<{ tenantId: string; sellerAccountId: string; keyDigests: readonly string[] }>,
  ) => Promise<readonly PostageOperationAuthority[]>;
  active: (
    input: Readonly<{ tenantId: string; sellerAccountId: string; subjectIds: readonly string[] }>,
  ) => Promise<readonly PostageOperationAuthority[]>;
}>;

type Deps = Readonly<{
  store: EventStore;
  /** The selected records still ready to ship, or null when readiness cannot be confirmed right now. */
  records: (access: PickAccess, recordIds: readonly string[]) => Promise<readonly ChannelRecordEntry[] | null>;
  operations: PostageOperations;
  provider?: PostageLabelProvider;
  funding: ChannelLabelFunding;
  now?: () => Date;
  /** How long one request keeps starting purchases before it answers with progress. */
  budgetMs?: number;
  concurrency?: number;
}>;

/** What a confirmed batch froze: the orders, each package's service and price, and no addresses. */
type FrozenBatchPackage = Readonly<{
  recordId: string;
  externalOrderReference: string;
  tenantId: string;
  version: number;
  mailpiece: "letter" | "parcel";
  service: ChannelPostageService;
  amountCents: number;
  currency: string;
  parcelReasons: readonly string[];
  signature: boolean;
}>;
type FrozenBatch = Readonly<{
  batch: string;
  attempt: string;
  digest: string;
  recordIds: readonly string[];
  totalCents: number;
  currency: string;
  packages: readonly FrozenBatchPackage[];
}>;

const batchPrefix = "fulfillment.channel-postage-batch-";
const confirmedType = "fulfillment.channel-postage-batch.confirmed";
const recordPrefix = "fulfillment.channel-fulfillment-record-";
const labelType = "fulfillment.channel-fulfillment-record.label-attached";
const maxPayloadBytes = 60 * 1024;
/** An unknown purchase is taken as not bought only once the provider has had this long to finish it. */
const settleMs = 5 * 60 * 1000;

async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

type ExclusionCode = "labeled" | "busy" | "package" | "ship-from" | "insurance" | "rate";

const exclusionText: Record<ExclusionCode, readonly [string, string]> = {
  labeled: [
    "fulfillment.features.channelFulfillment.postage.labeled",
    "fulfillment.features.channelFulfillment.postage.labeledAction",
  ],
  busy: [
    "fulfillment.features.channelFulfillment.postage.busy",
    "fulfillment.features.channelFulfillment.postage.busyAction",
  ],
  package: [
    "fulfillment.features.channelFulfillment.postage.package",
    "fulfillment.features.channelFulfillment.postage.packageAction",
  ],
  "ship-from": [
    "fulfillment.features.channelFulfillment.postage.shipFrom",
    "fulfillment.features.channelFulfillment.postage.shipFromAction",
  ],
  insurance: [
    "fulfillment.features.channelFulfillment.postage.insurance",
    "fulfillment.features.channelFulfillment.postage.insuranceAction",
  ],
  rate: [
    "fulfillment.features.channelFulfillment.postage.rate",
    "fulfillment.features.channelFulfillment.postage.rateAction",
  ],
};

const reasonText: Record<NotBoughtReason, readonly [string, string]> = {
  "rate-changed": [
    "fulfillment.features.channelFulfillment.postage.rateChanged",
    "fulfillment.features.channelFulfillment.postage.rateChangedAction",
  ],
  "funding-insufficient": [
    "fulfillment.features.channelFulfillment.postage.fundingInsufficient",
    "fulfillment.features.channelFulfillment.postage.fundingInsufficientAction",
  ],
  "funding-unavailable": [
    "fulfillment.features.channelFulfillment.postage.fundingFailed",
    "fulfillment.features.channelFulfillment.postage.fundingFailedAction",
  ],
  "service-unavailable": [
    "fulfillment.features.channelFulfillment.postage.serviceUnavailable",
    "fulfillment.features.channelFulfillment.postage.serviceUnavailableAction",
  ],
  elsewhere: [
    "fulfillment.features.channelFulfillment.postage.elsewhere",
    "fulfillment.features.channelFulfillment.postage.elsewhereAction",
  ],
  "not-purchased": [
    "fulfillment.features.channelFulfillment.postage.notPurchased",
    "fulfillment.features.channelFulfillment.postage.notPurchasedAction",
  ],
  unavailable: [
    "fulfillment.features.channelFulfillment.postage.unavailable",
    "fulfillment.features.channelFulfillment.postage.unavailableAction",
  ],
};

function notes(pkg: Pick<FrozenBatchPackage, "externalOrderReference" | "parcelReasons" | "signature">) {
  const order = pkg.externalOrderReference;
  const lines = new Set<string>();
  for (const reason of pkg.parcelReasons) {
    if (reason === "declared-value-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteValue", { order }));
    else if (reason === "shipping-option-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteFaster", { order }));
    else if (reason === "product-type-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteProduct", { order }));
    else if (reason.startsWith("too-"))
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteSize", { order }));
    else lines.add(t("fulfillment.features.channelFulfillment.postage.noteParcel", { order }));
  }
  if (pkg.signature) lines.add(t("fulfillment.features.channelFulfillment.postage.noteSignature", { order }));
  return [...lines];
}

function view(pkg: FrozenBatchPackage): PostagePackageView {
  return {
    recordId: pkg.recordId,
    externalOrderReference: pkg.externalOrderReference,
    mailpiece: pkg.mailpiece,
    service: pkg.service,
    amountCents: pkg.amountCents,
    currency: pkg.currency,
    notes: notes(pkg),
  };
}

function exclusion(entry: ChannelRecordEntry, code: ExclusionCode): PostageExclusion {
  const order = entry.record.externalOrderReference;
  const [reason, nextAction] = exclusionText[code];
  return {
    recordId: entry.record.channelFulfillmentRecordId,
    externalOrderReference: order,
    code,
    reason: t(reason, { order }),
    nextAction: t(nextAction, { order }),
  };
}

function storedRequest(batch: string, pkg: FrozenBatchPackage, plan: ChannelLabelPlan) {
  // Everything that decides the price, without the addresses: those stay on the private record.
  return {
    batch,
    subjectKind: "channel-fulfillment-record",
    subjectId: pkg.recordId,
    serviceLevel: pkg.service,
    amountCents: pkg.amountCents,
    currency: pkg.currency,
    deliveryConfirmation: plan.request.deliveryConfirmation ?? null,
    insuranceAmount: plan.request.insuranceAmount ?? null,
    labelSize: plan.request.labelSize ?? null,
    package: plan.request.package,
  };
}

/** Refusals the provider makes before it buys anything. Any other failure may have bought. */
function refusedBeforeBuying(error: unknown): NotBoughtReason | null {
  if (error instanceof PostageRateChangedError) return "rate-changed";
  if (
    error instanceof PostageLabelProviderError &&
    error.kind === "capability" &&
    (error.capability === "usps-rate" || error.capability === "usps-service-level")
  )
    return "service-unavailable";
  return null;
}

export function createChannelPostage(deps: Deps) {
  const { store, operations, funding } = deps;
  const now = deps.now ?? (() => new Date());
  // Each request answers with progress well inside the seller host's wait; the page continues the rest.
  const budgetMs = deps.budgetMs ?? 8_000;
  const concurrency = deps.concurrency ?? 4;

  async function review(access: PickAccess, recordIds: readonly string[]) {
    const entries = await deps.records(access, recordIds);
    if (!entries) return { error: "sources_unavailable" } as const;
    if (entries.length !== recordIds.length) return { error: "selection_unavailable" } as const;
    const provider = deps.provider;
    if (!provider?.quoteUspsLabel) return { error: "rates_unavailable" } as const;
    const quote = provider.quoteUspsLabel.bind(provider);
    const byId = new Map(entries.map((entry) => [entry.record.channelFulfillmentRecordId, entry]));
    const ordered = recordIds.map((id) => byId.get(id)!);
    const busy = new Set<string>();
    for (const tenantId of new Set(ordered.map((entry) => entry.tenantId)))
      for (const operation of await operations.active({
        tenantId,
        sellerAccountId: access.accountId,
        subjectIds: ordered
          .filter((entry) => entry.tenantId === tenantId)
          .map((e) => e.record.channelFulfillmentRecordId),
      }))
        busy.add(operation.subject_id);
    const excluded: PostageExclusion[] = [];
    const candidates: { entry: ChannelRecordEntry; plan: ChannelLabelPlan }[] = [];
    for (const entry of ordered) {
      if (entry.labeled) excluded.push(exclusion(entry, "labeled"));
      else if (busy.has(entry.record.channelFulfillmentRecordId)) excluded.push(exclusion(entry, "busy"));
      else {
        const plan = channelLabelPlan(entry.record);
        if ("excluded" in plan) excluded.push(exclusion(entry, plan.excluded));
        else candidates.push({ entry, plan });
      }
    }
    const quotes = await mapLimit(candidates, concurrency * 2, ({ plan }) => quote(plan.request).catch(() => null));
    const frozen: FrozenBatchPackage[] = [];
    candidates.forEach(({ entry, plan }, index) => {
      const rate = quotes[index];
      if (
        !rate ||
        rate.postageCurrency !== "USD" ||
        !Number.isSafeInteger(rate.postageAmountCents) ||
        rate.postageAmountCents < 0
      )
        return void excluded.push(exclusion(entry, "rate"));
      frozen.push({
        recordId: entry.record.channelFulfillmentRecordId,
        externalOrderReference: entry.record.externalOrderReference,
        tenantId: entry.tenantId,
        version: entry.version,
        mailpiece: plan.mailpiece,
        service: plan.service,
        amountCents: rate.postageAmountCents,
        currency: "USD",
        parcelReasons: plan.parcelReasons,
        signature: plan.signature,
      });
    });
    const totalCents = frozen.reduce((sum, pkg) => sum + pkg.amountCents, 0);
    const services = new Map<
      ChannelPostageService,
      { service: ChannelPostageService; count: number; totalCents: number }
    >();
    for (const pkg of frozen) {
      const line = services.get(pkg.service) ?? { service: pkg.service, count: 0, totalCents: 0 };
      line.count++;
      line.totalCents += pkg.amountCents;
      services.set(pkg.service, line);
    }
    const source = await funding.source(access.accountId);
    let covered = 0;
    if (source.kind === "wallet") {
      let left = source.availableCents;
      for (const pkg of frozen) {
        if (pkg.amountCents > left) break;
        left -= pkg.amountCents;
        covered++;
      }
    }
    const blocker =
      source.kind === "unavailable"
        ? {
            code: "funding-unavailable" as const,
            reason: t("fulfillment.features.channelFulfillment.postage.fundingUnavailable"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.fundingUnavailableAction"),
          }
        : !frozen.length
          ? {
              code: "nothing" as const,
              reason: t("fulfillment.features.channelFulfillment.postage.nothing"),
              nextAction: t("fulfillment.features.channelFulfillment.postage.nothingAction"),
            }
          : undefined;
    const preview: PostagePreview = {
      attempt: randomUUID(),
      digest: postageDigest(frozen, source.kind),
      recordIds: [...recordIds],
      packages: frozen.map(view),
      excluded,
      packageCount: frozen.length,
      totalCents,
      currency: "USD",
      byService: [...services.values()],
      funding:
        source.kind === "wallet"
          ? {
              kind: "wallet",
              availableCents: source.availableCents,
              balanceAfterCents: source.availableCents - totalCents,
              ...(covered < frozen.length ? { coversCount: covered } : {}),
            }
          : { kind: source.kind },
      canBuy: !blocker && covered + (source.kind === "wallet" ? 0 : frozen.length) > 0,
      ...(blocker ? { blocker } : {}),
    };
    return { preview, frozen };
  }

  async function readBatch(batch: string, access: PickAccess, context: EventStoreContext) {
    const history = await readCompleteStream(store, { streamId: batchPrefix + batch });
    const confirmed = history.find((event) => event.eventType === confirmedType);
    if (!confirmed) return null;
    // Only the seller who confirmed a batch, in the tenant they confirmed it in, can read or continue it.
    if (confirmed.forAccountId !== access.accountId || confirmed.tenantId !== context.tenantId)
      return "foreign" as const;
    return confirmed.payload as FrozenBatch;
  }

  async function ledger(batch: FrozenBatch, sellerAccountId: string) {
    const found = new Map<string, PostageOperationAuthority>();
    for (const tenantId of new Set(batch.packages.map((pkg) => pkg.tenantId))) {
      const digests = new Map(
        batch.packages
          .filter((pkg) => pkg.tenantId === tenantId)
          .map((pkg) => [packageKeyDigest(batch.batch, pkg.recordId), pkg.recordId]),
      );
      for (const operation of await operations.byDigests({
        tenantId,
        sellerAccountId,
        keyDigests: [...digests.keys()],
      })) {
        const recordId = digests.get(operation.key_digest);
        if (recordId && operation.subject_id === recordId) found.set(recordId, operation);
      }
    }
    return found;
  }

  function hold(sellerAccountId: string, operationId: string, pkg: FrozenBatchPackage): LabelFundingHold {
    return {
      sellerAccountId,
      operationId,
      recordId: pkg.recordId,
      amountCents: pkg.amountCents,
      currency: pkg.currency,
    };
  }

  async function attach(
    pkg: FrozenBatchPackage,
    label: PurchasedPostageLabel,
    batch: string,
    context: EventStoreContext,
  ) {
    const streamId = recordPrefix + pkg.recordId;
    for (let attempt = 0; attempt < 3; attempt++) {
      const history = await readCompleteStream(store, { streamId });
      const first = history[0];
      if (!first) throw new Error("The order's record is missing.");
      if (
        history.some(
          (event) => event.eventType === labelType && event.payload.providerLabelId === label.providerLabelId,
        )
      )
        return;
      try {
        await store.appendToStream({
          streamId,
          expectedVersion: history.at(-1)!.streamVersion,
          wakeSourceContextName: "fulfillment",
          context: {
            tenantId: first.tenantId,
            audit: { performedByUserId: context.audit.performedByUserId, forAccountId: first.forAccountId },
          },
          events: [
            {
              eventType: labelType,
              payload: {
                channelFulfillmentRecordId: pkg.recordId,
                batch,
                carrierName: label.carrierName,
                serviceLevel: label.serviceLevel,
                trackingIdentifier: label.trackingIdentifier,
                labelDocumentUrl: label.labelDocumentUrl,
                providerName: label.providerName,
                providerMode: label.providerMode,
                providerShipmentId: label.providerShipmentId,
                providerLabelId: label.providerLabelId,
                postageAmountCents: label.postageAmountCents,
                postageCurrency: label.postageCurrency,
                purchasedAt: label.purchasedAt,
              },
            },
          ],
        });
        return;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "concurrency_conflict")) throw error;
      }
    }
    throw new Error("The order's record kept changing while its label was attached.");
  }

  /** Records a bought label on its order, charges its hold and closes the purchase. */
  async function finalize(
    claim: ClaimedPostageOperation | PostageOperationAuthority,
    label: PurchasedPostageLabel,
    pkg: FrozenBatchPackage,
    batch: string,
    access: PickAccess,
    context: EventStoreContext,
  ) {
    await attach(pkg, label, batch, context);
    await funding.settle(hold(access.accountId, claim.operation_id, pkg), label);
    await operations.transition({
      claim: claim as ClaimedPostageOperation,
      from: "provider-succeeded",
      to: "effect-applied",
      completedAt: label.purchasedAt,
    });
  }

  async function finishBought(
    operation: PostageOperationAuthority,
    pkg: FrozenBatchPackage,
    batch: string,
    access: PickAccess,
    context: EventStoreContext,
  ) {
    const claim = await operations.claimFinalization(operation);
    if (!claim || !claim.provider_result_json) return;
    await finalize(claim, claim.provider_result_json as PurchasedPostageLabel, pkg, batch, access, context);
  }

  async function buyOne(
    batch: FrozenBatch,
    pkg: FrozenBatchPackage,
    entry: ChannelRecordEntry | undefined,
    existing: PostageOperationAuthority | undefined,
    access: PickAccess,
    context: EventStoreContext,
  ) {
    if (existing?.status === "provider-succeeded") return finishBought(existing, pkg, batch.batch, access, context);
    if (existing && existing.status !== "reserved") return;
    const provider = deps.provider!;
    const plan = entry && !entry.labeled ? channelLabelPlan(entry.record) : null;
    const usable = plan && !("excluded" in plan) && plan.service === pkg.service ? plan : null;
    const stored = usable ? storedRequest(batch.batch, pkg, usable) : { batch: batch.batch, subjectId: pkg.recordId };
    const reservation = await operations
      .reserve({
        tenantId: pkg.tenantId,
        sellerAccountId: access.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId: pkg.recordId,
        keyDigest: packageKeyDigest(batch.batch, pkg.recordId),
        requestHash: createHash("sha256").update(JSON.stringify(stored)).digest("hex"),
        targetKey: `purchase:${pkg.recordId}:initial`,
        operationKind: "purchase-usps-label",
        providerName: provider.providerName,
        providerMode: provider.providerMode,
        request: stored,
        now: now().toISOString(),
      })
      // An order whose authority is gone cannot be bought; reading the batch says so.
      .catch(() => null);
    if (!reservation || reservation.targetConflict) return;
    const operation = reservation.operation;
    if (operation.status === "provider-succeeded") return finishBought(operation, pkg, batch.batch, access, context);
    if (operation.status !== "reserved") return;
    const claim = await operations.claimReserved(operation);
    if (!claim) return;
    const close = (closedReason: string, from: "reserved" | "invoking" = "reserved") =>
      operations.transition({ claim, from, to: "failed-safe", closedReason, completedAt: now().toISOString() });
    if (!usable) return void (await close("order-unavailable"));
    const funds = hold(access.accountId, claim.operation_id, pkg);
    const funded = await funding.reserve(funds).catch(async () => {
      await funding.release(funds).catch(() => {});
      return "unavailable" as const;
    });
    if (funded !== "held")
      return void (await close(funded === "insufficient" ? "funding-insufficient" : "funding-unavailable"));
    const invoking = await operations.transition({ claim, from: "reserved", to: "invoking", providerInvoked: true });
    // The claim lapsed and another request may hold this purchase now: keep its hold for that request.
    if (!invoking) return;
    let label: PurchasedPostageLabel;
    try {
      label = await provider.purchaseUspsLabel({
        ...usable.request,
        idempotencyKey: claim.provider_idempotency_key!,
        maxPostageAmountCents: pkg.amountCents,
      });
    } catch (error) {
      const refused = refusedBeforeBuying(error);
      if (refused) {
        await close(refused, "invoking");
        await funding.release(funds);
        return;
      }
      // The provider may have bought it: keep the hold and the purchase open until it is checked.
      await operations.transition({
        claim,
        from: "invoking",
        to: "ambiguous",
        providerInvoked: true,
        closedReason: "invocation-outcome-unknown",
      });
      return;
    }
    const succeeded = await operations.transition({
      claim,
      from: "invoking",
      to: "provider-succeeded",
      providerInvoked: true,
      providerShipmentId: label.providerShipmentId,
      providerLabelId: label.providerLabelId,
      trackingIdentifier: label.trackingIdentifier,
      providerResult: label,
    });
    if (!succeeded) return;
    await finalize(succeeded, label, pkg, batch.batch, access, context);
  }

  async function work(batch: FrozenBatch, access: PickAccess, context: EventStoreContext) {
    const deadline = now().getTime() + budgetMs;
    const found = await ledger(batch, access.accountId);
    const pending = batch.packages.filter((pkg) => {
      const status = found.get(pkg.recordId)?.status;
      return !status || status === "reserved" || status === "provider-succeeded";
    });
    if (!pending.length) return;
    await mapLimit(pending, concurrency, async (pkg) => {
      if (now().getTime() > deadline) return;
      const existing = found.get(pkg.recordId);
      if (existing?.status === "provider-succeeded") return finishBought(existing, pkg, batch.batch, access, context);
      // Readiness is read again right before each purchase, so an order cancelled mid-batch is skipped.
      const ready = await deps.records(access, [pkg.recordId]);
      // Without a readiness answer nothing new is bought; the package keeps waiting.
      if (!ready) return;
      await buyOne(batch, pkg, ready[0], existing, access, context);
    });
  }

  async function progress(batch: FrozenBatch, access: PickAccess): Promise<PostageBatch> {
    const found = await ledger(batch, access.accountId);
    const unstarted = batch.packages.filter((pkg) => !found.has(pkg.recordId)).map((pkg) => pkg.recordId);
    const ready = unstarted.length ? await deps.records(access, unstarted) : [];
    const available = new Set(
      (ready ?? []).filter((entry) => !entry.labeled).map((entry) => entry.record.channelFulfillmentRecordId),
    );
    const at = now();
    const packages: PostageBatchPackage[] = batch.packages.map((pkg) => {
      const operation = found.get(pkg.recordId);
      let { state, reason } = packageState(operation, at);
      if (state === "waiting" && ready && !available.has(pkg.recordId)) {
        state = "not-bought";
        reason = "unavailable";
      }
      const order = pkg.externalOrderReference;
      const label = state === "bought" ? (operation?.provider_result_json as PurchasedPostageLabel | null) : null;
      const words =
        state === "checking"
          ? {
              message: t("fulfillment.features.channelFulfillment.postage.checking", { order }),
              nextAction: t("fulfillment.features.channelFulfillment.postage.checkingAction"),
            }
          : state === "not-bought" && reason
            ? { message: t(reasonText[reason][0], { order }), nextAction: t(reasonText[reason][1], { order }) }
            : {};
      return {
        ...view(pkg),
        state,
        ...(reason ? { reason } : {}),
        ...words,
        ...(label
          ? {
              trackingIdentifier: label.trackingIdentifier,
              labelUrl: label.labelDocumentUrl,
              paidCents: label.postageAmountCents ?? pkg.amountCents,
            }
          : {}),
      };
    });
    const count = (state: string) => packages.filter((pkg) => pkg.state === state).length;
    const because = (reason: NotBoughtReason) => packages.filter((pkg) => pkg.reason === reason).length;
    const boughtCount = count("bought");
    const notices: PostageNotice[] = [];
    if (because("funding-insufficient"))
      notices.push({
        code: "funding-insufficient",
        message: t("fulfillment.features.channelFulfillment.postage.covers", {
          bought: boughtCount,
          total: packages.length,
        }),
        nextAction: t("fulfillment.features.channelFulfillment.postage.coversAction"),
      });
    const changed = because("rate-changed");
    if (changed)
      notices.push({
        code: "rate-changed",
        message:
          changed === 1
            ? t("fulfillment.features.channelFulfillment.postage.ratesChangedOne")
            : t("fulfillment.features.channelFulfillment.postage.ratesChangedMany", { count: changed }),
        nextAction: t("fulfillment.features.channelFulfillment.postage.ratesChangedAction"),
      });
    const checking = count("checking");
    if (checking)
      notices.push({
        code: "checking",
        message:
          checking === 1
            ? t("fulfillment.features.channelFulfillment.postage.checkingOne")
            : t("fulfillment.features.channelFulfillment.postage.checkingMany", { count: checking }),
      });
    return {
      batch: batch.batch,
      attempt: batch.attempt,
      digest: batch.digest,
      recordIds: batch.recordIds,
      packageCount: packages.length,
      totalCents: batch.totalCents,
      currency: batch.currency,
      boughtCount,
      paidCents: packages.reduce((sum, pkg) => sum + (pkg.paidCents ?? 0), 0),
      waitingCount: count("waiting"),
      buyingCount: count("buying"),
      checkingCount: count("checking"),
      notBoughtCount: count("not-bought"),
      done: !count("waiting") && !count("buying"),
      packages,
      notices,
    };
  }

  return {
    async preview(access: PickAccess, recordIds: readonly string[]) {
      const result = await review(access, recordIds);
      return "error" in result ? result : result.preview;
    },

    /**
     * Confirms a reviewed batch once and buys what it can within one request. Sending the same
     * confirmation again continues the same batch: a package already bought, being bought, or
     * whose outcome is unknown is never bought again.
     */
    async buy(access: PickAccess, context: EventStoreContext, input: PostageConfirmation) {
      if (context.audit.forAccountId !== access.accountId || !deps.provider)
        return { error: "selection_unavailable" } as const;
      const batch = postageBatchId(access.accountId, input.attempt);
      let frozen = await readBatch(batch, access, context);
      if (frozen === "foreign") return { error: "selection_unavailable" } as const;
      if (!frozen) {
        const fresh = await review(access, input.recordIds);
        if ("error" in fresh) return fresh;
        if (fresh.preview.digest !== input.digest) return { error: "rates_changed", preview: fresh.preview } as const;
        if (!fresh.preview.canBuy) return { error: "cannot_buy", preview: fresh.preview } as const;
        const payload: FrozenBatch = {
          batch,
          attempt: input.attempt,
          digest: input.digest,
          recordIds: [...input.recordIds],
          totalCents: fresh.preview.totalCents,
          currency: fresh.preview.currency,
          packages: fresh.frozen,
        };
        if (Buffer.byteLength(JSON.stringify(payload)) > maxPayloadBytes) return { error: "too_many" } as const;
        try {
          await store.appendToStream({
            streamId: batchPrefix + batch,
            expectedVersion: "no_stream",
            wakeSourceContextName: "fulfillment",
            context,
            events: [{ eventType: confirmedType, payload }],
          });
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "concurrency_conflict")) throw error;
        }
        frozen = await readBatch(batch, access, context);
        if (!frozen || frozen === "foreign") return { error: "selection_unavailable" } as const;
      }
      if (
        frozen.digest !== input.digest ||
        frozen.recordIds.length !== input.recordIds.length ||
        frozen.recordIds.some((id, index) => id !== input.recordIds[index])
      )
        return { error: "selection_unavailable" } as const;
      await work(frozen, access, context);
      return progress(frozen, access);
    },

    async batch(access: PickAccess, context: EventStoreContext, attempt: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      return progress(frozen, access);
    },

    /**
     * Asks the provider whether a purchase with an unknown outcome bought a label. A label found is
     * recorded and charged once; a purchase the provider has no label for, after it has had time to
     * finish, is closed and its hold returned. Anything else stays unknown and is never retried.
     */
    async check(access: PickAccess, context: EventStoreContext, attempt: string, recordId: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      const pkg = frozen.packages.find((candidate) => candidate.recordId === recordId);
      let operation = pkg ? (await ledger(frozen, access.accountId)).get(recordId) : undefined;
      const provider = deps.provider;
      if (pkg && operation && provider) {
        if (operation.status === "invoking" && packageState(operation, now()).state === "checking")
          operation = (await operations.expireInvoking(operation.operation_id, operation.tenant_id)) ?? operation;
        if (operation.status === "provider-succeeded")
          await finishBought(operation, pkg, frozen.batch, access, context);
        else if (operation.status === "ambiguous" && provider.recoverPurchasedUspsLabel) {
          const startedAt = new Date(operation.created_at).getTime();
          const claim = await operations.claimAmbiguous(operation);
          if (claim) {
            const request = claim.request_json as { insuranceAmount?: string | null };
            const label = await provider
              .recoverPurchasedUspsLabel({
                idempotencyKey: claim.provider_idempotency_key!,
                insuranceAmount: request.insuranceAmount ?? null,
              })
              .catch(() => undefined);
            if (label) {
              const succeeded = await operations.transition({
                claim,
                from: "ambiguous",
                to: "provider-succeeded",
                providerShipmentId: label.providerShipmentId,
                providerLabelId: label.providerLabelId,
                trackingIdentifier: label.trackingIdentifier,
                providerResult: label,
              });
              if (succeeded) await finalize(succeeded, label, pkg, frozen.batch, access, context);
            } else if (label === null && now().getTime() - startedAt > settleMs) {
              const closed = await operations.transition({
                claim,
                from: "ambiguous",
                to: "failed-safe",
                closedReason: "provider-not-purchased",
                completedAt: now().toISOString(),
              });
              if (closed) await funding.release(hold(access.accountId, claim.operation_id, pkg));
            }
          }
        }
      }
      return progress(frozen, access);
    },
  };
}
