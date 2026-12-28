import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { isDamagedCredential } from "../../credentials/domain/contracts";
import { discoverLegacyListings, postEbayJson, type EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { discoverEbayOffers } from "../../ebay-connection/api/listing-discovery";
import { readEbayMatchState } from "../../ebay-connection/api/listing-matches";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import {
  EbaySetupAuthenticationDenied,
  readEbaySetupJson,
  type SetupRead,
} from "../../ebay-connection/api/setup-listing";
import type { EbayGrant } from "../../ebay-connection/domain/configuration";
import {
  censusLimits,
  type CensusLimits,
  type EbayLegacyListing,
  type LegacyProgress,
} from "../../ebay-connection/domain/legacy-listings";
import type { ListingCheckpoint } from "../../ebay-connection/domain/listing-matches";
import { EbayConnectionError } from "../../ebay-connection/domain/oauth";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import {
  reserveListingCensus,
  settleListingCensus,
  spendListingCensusCall,
} from "../../ebay-connection/read-model/listing-census-budget";
import { matchingStock } from "../../ebay-connection/read-model/listing-matches";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";
import type { OutboundSyncRuntimeDependencies } from "../../outbound-sync/domain/contracts";
import { labelAnswers, labelFile, UnreadableResult } from "../domain/feed-file";
import {
  judgeListingLabels,
  labelReadsPerDay,
  maximumLabels,
  parseLabelCommand,
  settledStatus,
  singleListings,
  type LabelChoice,
  type LabelList,
  type LabelStatus,
} from "../domain/listing-labels";
import {
  claimLabelLook,
  claimLabelRun,
  confirmLabels,
  countLabelLook,
  countLabelRows,
  delayLabelLooks,
  endLabelCheck,
  failLabelRun,
  finishLabelList,
  finishLabelRun,
  forgetLabels,
  LabelLeaseLost,
  postponeLabelRun,
  readKnownSkus,
  readLabelRows,
  readLabelRun,
  readOpenLabels,
  requestLabelList,
  saveLabelProgress,
  saveLabelTask,
  settleLabels,
  startLabelReading,
  startLabelUpload,
  writeLabels,
  type LabelResult,
  type LabelRow,
  type LabelRunClaim,
  type LabelStage,
} from "../read-model/store";
import { createLabelTask, EbayFeedError, readLabelResult, readLabelTask, uploadLabelFile } from "./feed";

type Target = Readonly<{ connectionId: string; accountId: string }>;
/** What was read so far, and which of those listings eBay calls single: the others have variations. */
type LabelCheckpoint = ListingCheckpoint & { single: string[] };

/** Why there is no list, or why nothing was sent. */
export type LabelRunFailure =
  // The seller's eBay access or setup has to be renewed first.
  | "access"
  // eBay's answer did not arrive or was incomplete.
  | "incomplete"
  // eBay answered in a way Chase Sets cannot read.
  | "unreadable"
  // The seller's labels, or all sellers together, asked eBay for as much as a day allows.
  | "seller-daily"
  | "app-daily";

export type ListingLabelsView =
  | Readonly<{ enabled: false }>
  | Readonly<{
      enabled: true;
      needs: "access" | null;
      stage: LabelStage | null;
      reason: string | null;
      readAt: string | null;
      list: (Omit<LabelList, "choices"> & Readonly<{ choices: readonly Omit<LabelChoice, "itemId">[] }>) | null;
      /** How many listings the seller confirmed last. */
      chosen: number;
      labels: readonly LabelRow[];
      counts: readonly Readonly<{ status: LabelStatus; count: number }>[];
    }>;

const leaseSeconds = 180;
const readMs = 60_000;
const maximumAttempts = 4;
const forgetMs = 10 * 60_000;
/** A list that takes longer than this to read is given up. */
const listSeconds = 900;
/** A confirmation that could not be sent for this long is dropped rather than sent out of the blue. */
const confirmationSeconds = 3600;
/** A next try to send may still go by the last full read of the seller's listings for this long. */
const freshSeconds = 300;
/** eBay takes a file within an hour of making its task, so a task without one after this never gets it. */
const uploadWindowSeconds = 65 * 60;
/** eBay works through a small file in minutes. After this its answer no longer counts as on its way. */
const answerSeconds = 24 * 3600;
/** eBay's words for a task it has no file for, one it is working on and one with a result file. */
const withoutFile = "CREATED";
const working = ["QUEUED", "IN_PROCESS"];
const answered = ["COMPLETED", "COMPLETED_WITH_ERROR", "PARTIALLY_PROCESSED"];

export class CensusRefused extends Error {
  constructor(readonly reason: LabelRunFailure) {
    super(reason);
  }
}

/** Gives a seller's eBay listings the custom labels that tie them to inventory, once the seller confirms each. */
export function createEbayListingLabels(deps: {
  db: PgTransactionalPool;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  /** Off, sellers see nothing of this and nothing is sent. Files eBay already has are still followed to the end. */
  enabled: boolean;
  readHold: OutboundSyncRuntimeDependencies["readAdditionalOutboundHold"];
  resolveBuffer: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
  read?: SetupRead;
  post?: EbayPost;
  transport?: typeof fetch;
  censusLimits?: CensusLimits;
}) {
  let forgetFrom = 0;
  const transport: typeof fetch = (...request) => (deps.transport ?? globalThis.fetch)(...request);

  async function listingLabels(
    target: Target,
    command?: { value: unknown; context: EventStoreContext },
  ): Promise<ListingLabelsView> {
    if (!deps.enabled) {
      if (command) throw new EbayConnectionError("unavailable");
      return { enabled: false };
    }
    const wanted = command ? parseLabelCommand(command.value) : null;
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
      const { scope, census } = await readEbayMatchState(target, db, envelope.rowId, envelope.tokenGeneration);
      const needs = scope.writable && census ? null : "access";
      if (wanted && needs) throw new EbaySetupError("read-only");
      if (wanted?.intent === "read") await requestLabelList(db, target);
      if (
        wanted?.intent === "confirm" &&
        !(await confirmLabels(db, target, { ...wanted, userId: command!.context.audit.performedByUserId }))
      )
        throw new EbaySetupError("generation-conflict");
      const run = await readLabelRun(db, target);
      return {
        enabled: true,
        needs,
        stage: run?.stage ?? null,
        reason: run?.reason ?? null,
        readAt: run?.readAt?.toISOString() ?? null,
        list:
          run?.stage === "ready" && run.list
            ? { ...run.list, choices: run.list.choices.map(({ itemId: _, ...choice }) => choice) }
            : null,
        chosen: run?.chosen?.length ?? 0,
        labels: await readLabelRows(db, target, maximumLabels),
        counts: await countLabelRows(db, target),
      };
    });
  }

  /** Does the one thing that has waited longest. Returns how much was done, so the job asks again until it is none. */
  async function processListingLabels(): Promise<number> {
    const { environment } = deps.ebayConnection;
    if (!environment) return 0;
    if (Date.now() >= forgetFrom) {
      await forgetLabels(deps.db);
      forgetFrom = Date.now() + forgetMs;
    }
    const claim = await claimLabelRun(
      deps.db,
      environment,
      deps.enabled ? ["reading", "confirmed", "sent"] : ["sent"],
      leaseSeconds,
    );
    if (claim) await work(claim);
    else {
      const due = await claimLabelLook(deps.db, environment);
      if (!due) return 0;
      await look(due);
    }
    return 1;
  }

  async function work(claim: LabelRunClaim) {
    try {
      if (claim.stage === "sent") await follow(claim);
      else if (claim.stage === "confirmed") await send(claim);
      else await list(claim);
    } catch (error) {
      if (!(error instanceof LabelLeaseLost)) throw error;
    }
  }

  async function list(claim: LabelRunClaim) {
    const found = await readListings(claim);
    if (!found) return;
    await withPgTransaction(deps.db, async (db) => {
      await finishLabelList(db, claim, { ...found.list, choices: found.list.choices.slice(0, maximumLabels) });
      if (found.reservation) await settleListingCensus(db, found.reservation);
    });
  }

  /** Reads eBay and stock as they are now. Null when that did not work, which the run then says itself. */
  async function readListings(claim: LabelRunClaim) {
    let { attempts, reservation } = claim;
    const late = claim.stage === "reading" && claim.askedFor > listSeconds;
    // An earlier try read everything. Soon after, only stock and the seller's setup are looked at again.
    const checked = claim.checkedFor !== null;
    const fresh = checked && claim.checkedFor! <= freshSeconds;
    try {
      if (late || attempts > maximumAttempts) throw new EbaySetupError("incomplete");
      const before = await deps.ebayConnection.withSellerSetupCredential(claim, async (db, envelope, material) => {
        const state = await readEbayMatchState(claim, db, envelope.rowId, envelope.tokenGeneration);
        if (!state.scope.writable || !state.census) throw new EbaySetupError("read-only");
        let reserved = reservation;
        if (!reserved && !fresh) {
          reserved = await reserve(db, state.scope.bindingId);
          await startLabelReading(db, claim, reserved);
        }
        return {
          ...state,
          reservation: reserved,
          skus: await readKnownSkus(db, state.scope.bindingId),
          grant: { environment: envelope.environment, accessToken: material.accessToken },
        };
      });
      reservation = before.reservation;
      let latest: LabelCheckpoint | undefined =
        claim.checkpoint && (fresh || !checked) ? readCheckpoint(claim.checkpoint) : undefined;
      const single = new Set(latest?.single);
      const readEbay = async (reserved: string) => {
        const signal = AbortSignal.timeout(readMs);
        const save = async (checkpoint: ListingCheckpoint) => {
          const further =
            checkpoint.checked > (latest?.checked ?? 0) || (checkpoint.legacy?.page ?? 0) > (latest?.legacy?.page ?? 0);
          // The listings are read from the first page again.
          if (!checkpoint.legacy?.page) single.clear();
          latest = { ...checkpoint, single: [...single] };
          if (further) attempts = 1;
          await saveLabelProgress(deps.db, claim, { checkpoint: JSON.stringify(latest), further }, leaseSeconds);
        };
        const offers = await discoverEbayOffers(deps.read ?? readEbaySetupJson, before.grant, signal, {
          resume: latest,
          save,
          prior: before.head?.payload.assigned ?? [],
          previousSkus: before.skus,
          skus: {},
        });
        const listings = await readCensus(
          before.grant,
          reserved,
          signal,
          { resume: latest?.legacy, save: (legacy) => save({ ...latest!, legacy }) },
          (listingId) => single.add(listingId),
        );
        return { offers, listings };
      };
      const { offers, listings } = before.reservation
        ? await readEbay(before.reservation)
        : { offers: latest!.offers, listings: latest!.legacy!.listings };
      const judged = await deps.ebayConnection.withSellerSetupCredential(claim, async (db, envelope) => {
        const { scope, setup, head } = await readEbayMatchState(claim, db, envelope.rowId, envelope.tokenGeneration);
        if (scope.bindingId !== before.scope.bindingId || scope.setupGeneration !== before.scope.setupGeneration)
          throw new EbaySetupError("incomplete");
        if (before.reservation) await settle(db, claim.connectionId, listings);
        const identities = listings.flatMap((listing) =>
          listing.items.map(({ product, variation, certificate }) => ({
            product,
            variation: variation ?? "",
            certificate,
          })),
        );
        const stock = await matchingStock(
          db,
          claim.accountId,
          setup,
          [...offers, ...identities],
          await deps.resolveBuffer(db),
        );
        const waiting = new Set((await readOpenLabels(db, claim.connectionId)).map(({ listingId }) => listingId));
        return judgeListingLabels(scope, offers, stock, head?.payload ?? null, listings, single, waiting);
      });
      return { list: judged, reservation: before.reservation };
    } catch (error) {
      const reason = failure(error);
      if (!reason) throw error;
      const again = reason === "incomplete" && !late && attempts < maximumAttempts;
      await withPgTransaction(deps.db, async (db) => {
        if (again) return postponeLabelRun(db, claim, 20);
        // Nothing was sent for a confirmation that ends here.
        if (claim.stage === "confirmed") await writeLabels(db, claim, claim.choices, "not-sent");
        await failLabelRun(db, claim, reason);
        if (reservation) await settleListingCensus(db, reservation);
      });
      return null;
    }
  }

  async function reserve(db: PgQueryable, bindingId: string) {
    // Labels have their own small number of reads a day, so they never use up the checks a seller asks for. The calls
    // still count toward what all sellers together may ask of eBay.
    const reserved = await reserveListingCensus(db, "labels:" + bindingId, "review", {
      ...(deps.censusLimits ?? censusLimits),
      sellerChecksPerDay: labelReadsPerDay,
    });
    if ("deferred" in reserved)
      throw new CensusRefused(reserved.deferred === "app-daily" ? "app-daily" : "seller-daily");
    return reserved.reservationId;
  }

  const readCensus = (
    grant: EbayGrant,
    reservation: string,
    signal: AbortSignal,
    progress: { resume?: LegacyProgress; save: (progress: LegacyProgress) => Promise<void> } = {
      save: async () => undefined,
    },
    single: (listingId: string) => void = () => undefined,
  ) =>
    discoverLegacyListings(naming(deps.post ?? postEbayJson, single), grant, signal, {
      ...progress,
      spend: () => spendListingCensusCall(deps.db, reservation),
    });

  async function settle(db: PgQueryable, connectionId: string, listings: readonly EbayLegacyListing[]) {
    const byId = new Map(listings.map((listing) => [listing.listingId, listing]));
    await settleLabels(
      db,
      connectionId,
      (await readOpenLabels(db, connectionId)).flatMap((sent) => {
        const status = settledStatus(sent, byId);
        return status ? [{ listingId: sent.listingId, status }] : [];
      }),
    );
  }

  /** Whether an operator or the connection's health holds changes to this seller's eBay back. */
  const held = async (claim: LabelRunClaim, environment: EbayGrant["environment"], db: PgQueryable) =>
    (
      await deps.readHold(
        { connectionId: claim.connectionId, providerIdentity: { providerKey: "ebay", environment } },
        db,
      )
    ).held;

  async function send(claim: LabelRunClaim) {
    let { choices } = claim;
    const giveUp = () =>
      withPgTransaction(deps.db, async (db) => {
        await writeLabels(db, claim, choices, "not-sent");
        await finishLabelRun(db, claim, [], "not-sent");
        if (claim.reservation) await settleListingCensus(db, claim.reservation);
      });
    if (claim.confirmedFor! > confirmationSeconds) return giveUp();
    const free = await deps.ebayConnection
      .withSellerSetupCredential(claim, async (db, envelope) => !(await held(claim, envelope.environment, db)))
      .catch(unusable);
    if (!free) return postponeLabelRun(deps.db, claim, 120, true);
    const found = await readListings(claim);
    if (!found) return;
    // A key names the listing, the item and the label, so what changed since the seller looked is left out.
    const current = new Set(found.list.choices.map(({ key }) => key));
    const changed = choices.filter(({ key }) => !current.has(key));
    choices = choices.filter(({ key }) => current.has(key));
    await withPgTransaction(deps.db, async (db) => {
      await writeLabels(db, claim, changed, "changed");
      if (found.reservation) await settleListingCensus(db, found.reservation);
      await (choices.length ? endLabelCheck(db, claim, choices) : finishLabelRun(db, claim, [], "not-sent"));
    });
    if (!choices.length) return;

    const file = labelFile(choices);
    const grant = await readGrant(claim);
    if (!grant) return postponeLabelRun(deps.db, claim, 60);
    let taskId: string;
    try {
      taskId = await createLabelTask(transport, grant);
    } catch (error) {
      if (!(error instanceof EbayFeedError)) throw error;
      warn(claim, error);
      // Without a file eBay did nothing, so the next try starts with a new task.
      if (error.kind === "refused" || claim.attempts >= maximumAttempts) return giveUp();
      return postponeLabelRun(deps.db, claim, 60 * claim.attempts);
    }
    await saveLabelTask(deps.db, claim, taskId);
    // The last look at the connection, the hold and the age of the confirmation. The upload follows at once.
    const upload = await deps.ebayConnection
      .withSellerSetupCredential(claim, async (db, envelope, material) => {
        await readEbayMatchState(claim, db, envelope.rowId, envelope.tokenGeneration);
        if (await held(claim, envelope.environment, db)) return null;
        const started = await startLabelUpload(db, claim, choices, {
          confirmation: confirmationSeconds,
          lease: leaseSeconds,
        });
        return { started, grant: { environment: envelope.environment, accessToken: material.accessToken } };
      })
      .catch(unusable);
    if (!upload) return postponeLabelRun(deps.db, claim, 120);
    if (!upload.started) return giveUp();
    try {
      await uploadLabelFile(transport, upload.grant, taskId, file);
    } catch (error) {
      if (!(error instanceof EbayFeedError)) throw error;
      warn({ ...claim, taskId }, error);
      if (error.kind === "refused") return finish(claim, [], "not-sent");
    }
    await postponeLabelRun(deps.db, claim, 10);
  }

  /** Finds out what became of a file eBay has, or may have. Never sends it again. */
  async function follow(claim: LabelRunClaim) {
    const taskId = claim.taskId!;
    const uploadedFor = claim.uploadedFor!;
    const later = () =>
      uploadedFor > answerSeconds
        ? finish(claim, [], "unknown")
        : postponeLabelRun(deps.db, claim, Math.min(10 * 2 ** Math.min(claim.attempts, 6), 600));
    const grant = await readGrant(claim);
    if (!grant) return later();
    try {
      const status = await readLabelTask(transport, grant, taskId);
      console.info("[channels] eBay's status for a label file", {
        connectionId: claim.connectionId,
        taskId,
        status,
        secondsSinceTask: Math.round(claim.taskFor!),
        secondsSinceUpload: Math.round(uploadedFor),
      });
      if (answered.includes(status)) {
        const file = await readLabelResult(transport, grant, taskId);
        const answers = labelAnswers(
          file,
          claim.choices.map(({ listingId }) => listingId),
        );
        return await finish(
          claim,
          [...answers].map(([listingId, answer]) =>
            answer.accepted
              ? { listingId, status: "accepted", message: null }
              : { listingId, status: "refused", message: answer.message },
          ),
          "unknown",
        );
      }
      if (status === withoutFile && claim.taskFor! > uploadWindowSeconds) return await finish(claim, [], "not-sent");
      if (status !== withoutFile && !working.includes(status)) {
        console.warn("[channels] eBay ended a label file without answers", {
          connectionId: claim.connectionId,
          taskId,
          status,
        });
        return await finish(claim, [], "unknown");
      }
    } catch (error) {
      if (error instanceof UnreadableResult) {
        console.warn("[channels] eBay's answers to a label file could not be read", {
          connectionId: claim.connectionId,
          taskId,
        });
        return finish(claim, [], "unknown");
      }
      if (!(error instanceof EbayFeedError)) throw error;
      warn(claim, error);
      // Once the task or its file stays gone, only the listings themselves can still tell.
      if (error.kind === "refused" && uploadedFor > confirmationSeconds) return finish(claim, [], "unknown");
    }
    return later();
  }

  const finish = (claim: LabelRunClaim, answers: readonly LabelResult[], otherwise: "unknown" | "not-sent") =>
    withPgTransaction(deps.db, (db) => finishLabelRun(db, claim, answers, otherwise));

  const readGrant = (target: Target): Promise<EbayGrant | null> =>
    deps.ebayConnection
      .withSellerSetupCredential(target, async (_db, envelope, material) => ({
        environment: envelope.environment,
        accessToken: material.accessToken,
      }))
      .catch(unusable);

  /** Reads the seller's listings back to see which of the sent labels they show. Only a full read counts as a look. */
  async function look({ listingIds, ...target }: Target & Readonly<{ listingIds: readonly string[] }>) {
    try {
      const { grant, reservation } = await deps.ebayConnection.withSellerSetupCredential(
        target,
        async (db, envelope, material) => {
          const { scope, census } = await readEbayMatchState(target, db, envelope.rowId, envelope.tokenGeneration);
          if (!census) throw new EbaySetupError("read-only");
          return {
            grant: { environment: envelope.environment, accessToken: material.accessToken },
            reservation: await reserve(db, scope.bindingId),
          };
        },
      );
      try {
        const listings = await readCensus(grant, reservation, AbortSignal.timeout(readMs));
        await withPgTransaction(deps.db, async (db) => {
          await countLabelLook(db, target.connectionId, listingIds);
          await settle(db, target.connectionId, listings);
        });
      } finally {
        await settleListingCensus(deps.db, reservation);
      }
    } catch (error) {
      if (!failure(error)) throw error;
      await delayLabelLooks(deps.db, target.connectionId, listingIds);
    }
  }

  return { listingLabels, processListingLabels };
}
export type EbayListingLabelServices = ReturnType<typeof createEbayListingLabels>;

/**
 * Names each listing eBay calls single as its pages come by. The listing check does not keep that, and a listing with
 * only one variation otherwise looks like one without any.
 */
export function naming(post: EbayPost, single: (listingId: string) => void): EbayPost {
  return async (...request) => {
    const answer = await post(...request);
    for (const listingId of singleListings(answer.body)) single(listingId);
    return answer;
  };
}

function warn(claim: LabelRunClaim, { step, kind, status, errorIds }: EbayFeedError) {
  console.warn("[channels] a step of an eBay label file did not work", {
    connectionId: claim.connectionId,
    taskId: claim.taskId,
    step,
    kind,
    status,
    errorIds,
  });
}

/** What was kept of a read. One that is damaged counts as a read that did not work, so the run ends after its tries. */
function readCheckpoint(kept: string): LabelCheckpoint {
  try {
    return JSON.parse(kept);
  } catch {
    throw new EbaySetupError("incomplete");
  }
}

/** What the seller is told about an error, or null for one that is not about eBay or their access to it. */
export function failure(error: unknown): LabelRunFailure | null {
  if (error instanceof CensusRefused) return error.reason;
  if (isDamagedCredential(error)) return "access";
  if (error instanceof EbaySetupError) {
    if (error.code === "legacy-unreadable") return "unreadable";
    return ["credential-not-current", "invalid-selection", "read-only"].includes(error.code) ? "access" : "incomplete";
  }
  if (error instanceof EbayConnectionError)
    return ["stale-authorization", "unavailable"].includes(error.code) ? "access" : "incomplete";
  // A refused token, a dropped connection to eBay and a read that took too long.
  if (error instanceof EbaySetupAuthenticationDenied || error instanceof TypeError) return "incomplete";
  return error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name) ? "incomplete" : null;
}

/** The seller's eBay access or setup cannot be used right now, which a later try may find fixed. */
function unusable(error: unknown): null {
  if (error instanceof EbaySetupError || error instanceof EbayConnectionError || isDamagedCredential(error))
    return null;
  throw error;
}
