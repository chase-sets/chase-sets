import { createHash, randomUUID } from "node:crypto";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  PostageLabelProviderError,
  PostageLiveModeError,
  PostageRateChangedError,
  type BoughtPostageLabel,
  type PostageLabelProvider,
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
  purchaseTarget,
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
  UnfinishedPostageBatch,
} from "./postage-contract";

/** The durable purchase ledger, one operation per package and label target. */
export type PostageOperations = Readonly<{
  reserve: (input: Parameters<typeof reservePostageOperation>[1]) => ReturnType<typeof reservePostageOperation>;
  claimReserved: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  claimFinalization: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  claimAmbiguous: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  release: (claim: ClaimedPostageOperation) => Promise<void>;
  transition: (input: Parameters<typeof transitionPostageOperation>[1]) => Promise<PostageOperationAuthority | null>;
  expireInvoking: (operationId: string, tenantId: string) => Promise<PostageOperationAuthority | null>;
  byDigests: (
    input: Readonly<{ tenantId: string; sellerAccountId: string; keyDigests: readonly string[] }>,
  ) => Promise<readonly PostageOperationAuthority[]>;
  active: (
    input: Readonly<{ sellerAccountId: string; subjectIds: readonly string[] }>,
  ) => Promise<readonly PostageOperationAuthority[]>;
}>;

/** The seller's ready orders, as the pick queue pages them, less the ones `exclude` names. */
export type PostageQueue = (
  access: PickAccess,
  cursor: string | undefined,
  exclude: (recordIds: readonly string[]) => Promise<ReadonlySet<string>>,
) => Promise<Readonly<Record<string, unknown>> | null>;

type Deps = Readonly<{
  store: EventStore;
  /** The selected records still ready to ship, or null when readiness cannot be confirmed right now. */
  records: (access: PickAccess, recordIds: readonly string[]) => Promise<readonly ChannelRecordEntry[] | null>;
  /** Which of these records the caller may see: the seller's own, inside their location scope, in any state. */
  visible: (access: PickAccess, recordIds: readonly string[]) => Promise<ReadonlySet<string>>;
  operations: PostageOperations;
  provider?: PostageLabelProvider;
  funding: ChannelLabelFunding;
  /**
   * The ids of the seller's confirmed batches in this tenant that still have a package whose
   * purchase is not closed, newest first. Closed batches are left out before the limit applies.
   */
  unfinishedBatches?: (
    input: Readonly<{ tenantId: string; accountId: string; limit: number }>,
  ) => Promise<readonly string[]>;
  queue?: PostageQueue;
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
type StoredRequest = ReturnType<typeof storedRequest>;

const batchPrefix = "fulfillment.channel-postage-batch-";
const confirmedType = "fulfillment.channel-postage-batch.confirmed";
const maxPayloadBytes = 60 * 1024;
/** How many unfinished batches the Choose screen lists, and how many candidates it looks through. */
const unfinishedBatchLimit = 5;
const unfinishedCandidateLimit = 20;

/** Runs `run` over the items, at most `limit` at once. Once `stopped` says so, no new item starts. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
  stopped: () => boolean = () => false,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stopped()) {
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
  "test-only": [
    "fulfillment.features.channelFulfillment.postage.testOnly",
    "fulfillment.features.channelFulfillment.postage.testOnlyAction",
  ],
};

function notes(pkg: Pick<FrozenBatchPackage, "externalOrderReference" | "parcelReasons" | "signature">) {
  const order = pkg.externalOrderReference;
  const lines = new Set<string>();
  for (const reason of pkg.parcelReasons) {
    if (reason === "declared-value-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteValue", { order }));
    else if (reason === "value-unverified")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteValueUnverified", { order }));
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

/**
 * Refusals the provider makes before it buys anything. Any other failure may have bought. These
 * close a purchase only on its first attempt: on a retry an earlier attempt may still finish.
 */
function refusedBeforeBuying(error: unknown): NotBoughtReason | null {
  if (error instanceof PostageLiveModeError) return "test-only";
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
  const mode = () => deps.provider?.providerMode ?? "test";

  /** This mode's purchases that hold these orders' labels: bought, being bought or not yet known. */
  async function holding(sellerAccountId: string, recordIds: readonly string[]) {
    const found = new Map<string, PostageOperationAuthority>();
    if (!recordIds.length) return found;
    for (const operation of await operations.active({ sellerAccountId, subjectIds: recordIds }))
      if (operation.target_key === purchaseTarget(operation.subject_id, mode()))
        found.set(operation.subject_id, operation);
    return found;
  }

  async function review(access: PickAccess, recordIds: readonly string[]) {
    const entries = await deps.records(access, recordIds);
    if (!entries) return { error: "sources_unavailable" } as const;
    if (entries.length !== recordIds.length) return { error: "selection_unavailable" } as const;
    const provider = deps.provider;
    if (
      !provider?.quoteUspsLabel ||
      !provider.createUspsShipment ||
      !provider.buyUspsShipment ||
      !provider.retrieveUspsShipment
    )
      return { error: "rates_unavailable" } as const;
    const quote = provider.quoteUspsLabel.bind(provider);
    const byId = new Map(entries.map((entry) => [entry.record.channelFulfillmentRecordId, entry]));
    const ordered = recordIds.map((id) => byId.get(id)!);
    const held = await holding(access.accountId, recordIds);
    const excluded: PostageExclusion[] = [];
    const candidates: { entry: ChannelRecordEntry; plan: ChannelLabelPlan }[] = [];
    for (const entry of ordered) {
      const operation = held.get(entry.record.channelFulfillmentRecordId);
      if (entry.labeled || operation?.status === "effect-applied") excluded.push(exclusion(entry, "labeled"));
      else if (operation) excluded.push(exclusion(entry, "busy"));
      else {
        const plan = channelLabelPlan(entry.record);
        if ("excluded" in plan) excluded.push(exclusion(entry, plan.excluded));
        else candidates.push({ entry, plan });
      }
    }
    // Quoting creates a provider shipment. Outside test mode nothing here may reach the provider, so
    // nothing is quoted and the review only says why it cannot buy.
    const live = provider.providerMode !== "test";
    const quotes = live
      ? []
      : await mapLimit(candidates, concurrency * 2, ({ plan }) => quote(plan.request).catch(() => null));
    const frozen: FrozenBatchPackage[] = [];
    if (!live)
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
      provider.providerMode !== "test"
        ? {
            code: "test-only" as const,
            reason: t("fulfillment.features.channelFulfillment.postage.liveUnavailable"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.liveUnavailableAction"),
          }
        : source.kind === "unavailable"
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
    const frozen = confirmed.payload as FrozenBatch;
    // A caller's location scope is checked on every read: each of the batch's orders must still be
    // theirs to see before any label link is shown or any purchase continues.
    const visible = await deps.visible(access, frozen.recordIds);
    if (frozen.recordIds.some((id) => !visible.has(id))) return "foreign" as const;
    return frozen;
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

  /**
   * Charges a bought label's hold and closes its purchase. Labels bought here are test labels: they
   * stay on the purchase ledger and the batch, never on the order's record, so a test label never
   * stands in for a real one.
   */
  async function finalize(
    claim: ClaimedPostageOperation | PostageOperationAuthority,
    label: BoughtPostageLabel,
    pkg: FrozenBatchPackage,
    access: PickAccess,
  ) {
    await funding.settle(hold(access.accountId, claim.operation_id, pkg), label);
    await operations.transition({
      claim: claim as ClaimedPostageOperation,
      from: "provider-succeeded",
      to: "effect-applied",
      completedAt: label.purchasedAt,
    });
  }

  async function finishBought(operation: PostageOperationAuthority, pkg: FrozenBatchPackage, access: PickAccess) {
    const claim = await operations.claimFinalization(operation);
    if (!claim || !claim.provider_result_json) return;
    await finalize(claim, claim.provider_result_json as BoughtPostageLabel, pkg, access);
  }

  async function recordBought(
    claim: ClaimedPostageOperation,
    from: "invoking" | "ambiguous",
    label: BoughtPostageLabel,
    pkg: FrozenBatchPackage,
    access: PickAccess,
  ) {
    const succeeded = await operations.transition({
      claim,
      from,
      to: "provider-succeeded",
      providerInvoked: true,
      providerShipmentId: label.providerShipmentId,
      providerLabelId: label.providerLabelId,
      // A letter's barcode is not tracking and is never kept as if it were.
      trackingIdentifier: pkg.mailpiece === "parcel" ? label.trackingIdentifier : null,
      providerResult: label,
    });
    if (succeeded) await finalize(succeeded, label, pkg, access);
  }

  async function buyOne(
    batch: FrozenBatch,
    pkg: FrozenBatchPackage,
    entry: ChannelRecordEntry | undefined,
    existing: PostageOperationAuthority | undefined,
    access: PickAccess,
    halted: () => boolean,
  ) {
    if (existing?.status === "provider-succeeded") return finishBought(existing, pkg, access);
    if (existing && existing.status !== "reserved") return;
    // Once the batch halts, nothing new starts: no reservation, no shipment and no buy. The halt is
    // checked again after every wait below, because another worker may have halted it meanwhile.
    if (halted()) return;
    const provider = deps.provider!;
    const plan = entry && !entry.labeled ? channelLabelPlan(entry.record) : null;
    const usable = plan && !("excluded" in plan) && plan.service === pkg.service ? plan : null;
    let operation = existing;
    if (!operation) {
      const stored = usable ? storedRequest(batch.batch, pkg, usable) : { batch: batch.batch, subjectId: pkg.recordId };
      // Any failure to record the reservation throws and stops the whole batch: see work().
      const reservation = await operations.reserve({
        tenantId: pkg.tenantId,
        sellerAccountId: access.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId: pkg.recordId,
        keyDigest: packageKeyDigest(batch.batch, pkg.recordId),
        requestHash: createHash("sha256").update(JSON.stringify(stored)).digest("hex"),
        targetKey: purchaseTarget(pkg.recordId, provider.providerMode),
        operationKind: "purchase-usps-label",
        providerName: provider.providerName,
        providerMode: provider.providerMode,
        request: stored,
        now: now().toISOString(),
      });
      if (reservation.targetConflict) return;
      operation = reservation.operation;
      if (operation.status === "provider-succeeded") return finishBought(operation, pkg, access);
      if (operation.status !== "reserved") return;
      if (halted()) return;
    }
    const claim = await operations.claimReserved(operation);
    if (!claim) return;
    // A halted batch hands the purchase back untouched, still reserved, for a later request. Any
    // funding hold stays with the purchase: holds are keyed by it, so the next request reuses it.
    const yieldClaim = () => operations.release(claim).catch(() => {});
    if (halted()) return yieldClaim();
    const funds = hold(access.accountId, claim.operation_id, pkg);
    // Closing returns the hold only when this request still held the purchase.
    const close = async (closedReason: string, from: "reserved" | "invoking" = "reserved") => {
      const closed = await operations.transition({
        claim,
        from,
        to: "failed-safe",
        closedReason,
        completedAt: now().toISOString(),
      });
      if (closed) await funding.release(funds);
    };
    if (!usable) return close("order-unavailable");
    const funded = await funding.reserve(funds).catch(async () => {
      await funding.release(funds).catch(() => {});
      return "unavailable" as const;
    });
    if (funded !== "held") return close(funded === "insufficient" ? "funding-insufficient" : "funding-unavailable");
    if (halted()) return yieldClaim();
    let shipmentId = claim.provider_shipment_id;
    if (!shipmentId) {
      // Creating a shipment buys nothing, so a failure here is a purchase that did not happen.
      const created = await deps.provider!.createUspsShipment!({
        ...usable.request,
        idempotencyKey: claim.provider_idempotency_key!,
      }).catch((error: unknown) => refusedBeforeBuying(error) ?? "provider-not-purchased");
      if (typeof created === "string") return close(created);
      // The shipment is recorded before anything is bought: every later attempt for this package,
      // from any request, buys this same shipment and never creates another.
      const recorded = await operations.transition({
        claim,
        from: "reserved",
        to: "reserved",
        providerShipmentId: created.providerShipmentId,
      });
      if (!recorded) return;
      shipmentId = created.providerShipmentId;
      if (halted()) return yieldClaim();
    }
    const invoking = await operations.transition({ claim, from: "reserved", to: "invoking", providerInvoked: true });
    // The claim lapsed and another request may hold this purchase now: keep its hold for that request.
    if (!invoking) return;
    if (halted()) {
      // Nothing was bought: put the purchase back to reserved on its same shipment. If that cannot be
      // recorded, it stays invoking, lapses to checking, and Check settles it on that one shipment.
      const back = await operations
        .transition({ claim, from: "invoking", to: "reserved", providerInvoked: false })
        .catch(() => null);
      if (back) await yieldClaim();
      return;
    }
    let label: BoughtPostageLabel;
    try {
      label = await provider.buyUspsShipment!({
        providerShipmentId: shipmentId,
        serviceLevel: usable.request.serviceLevel,
        insuranceAmount: usable.request.insuranceAmount ?? null,
        maxPostage: { amountCents: pkg.amountCents, currency: pkg.currency },
      });
    } catch (error) {
      // This is the shipment's first buy, so a refusal made before buying is final.
      const refused = refusedBeforeBuying(error);
      if (refused) return close(refused, "invoking");
      // The provider may have bought it, or may still: keep the hold and the purchase open until checked.
      const unknown = await operations.transition({
        claim,
        from: "invoking",
        to: "ambiguous",
        providerInvoked: true,
        closedReason: "invocation-outcome-unknown",
      });
      // Free it for the seller's Check straight away.
      if (unknown) await operations.release(claim);
      return;
    }
    await recordBought(claim, "invoking", label, pkg, access);
  }

  async function work(batch: FrozenBatch, access: PickAccess) {
    const deadline = now().getTime() + budgetMs;
    const found = await ledger(batch, access.accountId);
    const pending = batch.packages.filter((pkg) => {
      const status = found.get(pkg.recordId)?.status;
      return !status || status === "reserved" || status === "provider-succeeded";
    });
    if (!pending.length) return;
    const halts: { error: unknown }[] = [];
    const halted = () => halts.length > 0;
    await mapLimit(
      pending,
      concurrency,
      async (pkg) => {
        if (now().getTime() > deadline) return;
        try {
          const existing = found.get(pkg.recordId);
          if (existing?.status === "provider-succeeded") return await finishBought(existing, pkg, access);
          // Readiness is read again right before each purchase, so an order cancelled mid-batch is skipped.
          const ready = await deps.records(access, [pkg.recordId]);
          // Without a readiness answer nothing new is bought; the package keeps waiting.
          if (!ready || halted()) return;
          await buyOne(batch, pkg, ready[0], existing, access, halted);
        } catch (error) {
          // The ledger could not say for certain what it holds. No purchase starts after that, in
          // any worker, until a later request reads the ledger again. Calls already made may finish.
          if (!halts.length) halts.push({ error });
        }
      },
      halted,
    );
    if (halts[0]) throw halts[0].error;
  }

  /**
   * Settles a purchase whose outcome is unknown, on the one shipment it was buying. A label on it,
   * with or without tracking, was bought. Otherwise that same shipment is bought again, which the
   * provider refuses to do twice; any other answer leaves it checking. Time never decides it.
   */
  async function settleUnknown(operation: PostageOperationAuthority, pkg: FrozenBatchPackage, access: PickAccess) {
    const provider = deps.provider;
    const request = operation.request_json as Partial<StoredRequest> | null;
    if (!provider?.retrieveUspsShipment || !provider.buyUspsShipment || !operation.provider_shipment_id) return;
    if (typeof request?.serviceLevel !== "string") return;
    const claim = await operations.claimAmbiguous(operation);
    if (!claim) return;
    const providerShipmentId = claim.provider_shipment_id!;
    const find = async () => {
      const found = await provider.retrieveUspsShipment!({ providerShipmentId }).catch(() => undefined);
      if (found !== null) return found;
      // Only an order still ready to ship is bought now.
      const ready = await deps.records(access, [pkg.recordId]);
      if (!ready?.[0] || ready[0].labeled) return undefined;
      return provider.buyUspsShipment!({
        providerShipmentId,
        serviceLevel: request.serviceLevel!,
        insuranceAmount: request.insuranceAmount ?? null,
        maxPostage: { amountCents: pkg.amountCents, currency: pkg.currency },
      }).catch(() => undefined);
    };
    const label = await find();
    // Still unknown: let the next Check try again straight away.
    if (!label) return operations.release(claim);
    await recordBought(claim, "ambiguous", label, pkg, access);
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
      const label = state === "bought" ? (operation?.provider_result_json as BoughtPostageLabel | null) : null;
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
              // A letter's barcode is never shown as tracking.
              ...(pkg.mailpiece === "parcel" && label.trackingIdentifier
                ? { trackingIdentifier: label.trackingIdentifier }
                : {}),
              ...(label.labelDocumentUrl ? { labelUrl: label.labelDocumentUrl } : {}),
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
        nextAction: t("fulfillment.features.channelFulfillment.postage.checkingNoticeAction"),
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
      checkingCount: checking,
      notBoughtCount: count("not-bought"),
      done: !count("waiting") && !count("buying"),
      packages,
      notices,
    };
  }

  /** The seller's batches that still need them: some labels not bought yet, or being checked. */
  async function unfinished(access: PickAccess, context: EventStoreContext): Promise<UnfinishedPostageBatch[]> {
    if (!deps.unfinishedBatches) return [];
    const ids = await deps.unfinishedBatches({
      tenantId: context.tenantId,
      accountId: access.accountId,
      limit: unfinishedCandidateLimit,
    });
    const found: UnfinishedPostageBatch[] = [];
    for (const id of ids) {
      if (found.length >= unfinishedBatchLimit) break;
      const frozen = await readBatch(id, access, context);
      if (!frozen || frozen === "foreign") continue;
      const state = await progress(frozen, access);
      if (state.done && !state.checkingCount) continue;
      found.push({
        attempt: frozen.attempt,
        packageCount: state.packageCount,
        boughtCount: state.boughtCount,
        checkingCount: state.checkingCount,
        orders: frozen.packages.map((pkg) => pkg.externalOrderReference),
      });
    }
    return found;
  }

  return {
    async preview(access: PickAccess, recordIds: readonly string[]) {
      const result = await review(access, recordIds);
      return "error" in result ? result : result.preview;
    },

    /**
     * The ready orders to choose from, without those that already have a label or one being bought,
     * and the seller's unfinished batches so an interrupted one can be found again.
     */
    async ready(access: PickAccess, context: EventStoreContext, cursor?: string) {
      if (!deps.queue) return null;
      const queue = await deps.queue(
        access,
        cursor,
        async (recordIds) => new Set((await holding(access.accountId, recordIds)).keys()),
      );
      if (!queue || "error" in queue) return queue;
      return { ...queue, unfinished: await unfinished(access, context) };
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
      await work(frozen, access);
      return progress(frozen, access);
    },

    async batch(access: PickAccess, context: EventStoreContext, attempt: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      return progress(frozen, access);
    },

    /**
     * Settles one package whose purchase outcome is unknown, on the shipment it was buying. A
     * package still being bought by a request that stopped answering is checked once its claim
     * lapses. Nothing here ever creates a second shipment or buys a second label.
     */
    async check(access: PickAccess, context: EventStoreContext, attempt: string, recordId: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      const pkg = frozen.packages.find((candidate) => candidate.recordId === recordId);
      let operation = pkg ? (await ledger(frozen, access.accountId)).get(recordId) : undefined;
      if (pkg && operation) {
        if (operation.status === "invoking" && packageState(operation, now()).state === "checking")
          operation = (await operations.expireInvoking(operation.operation_id, operation.tenant_id)) ?? operation;
        if (operation.status === "provider-succeeded") await finishBought(operation, pkg, access);
        else if (operation.status === "ambiguous") await settleUnknown(operation, pkg, access);
      }
      return progress(frozen, access);
    },
  };
}
