import { createHash } from "node:crypto";
import { recordMappedChannelSale, rememberRecordedSale } from "./sale-recorder";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import {
  createPostgresAggregateSnapshotStore,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  withPgTransaction,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { createChannelsEventStore } from "../../connections/api/owner-epochs";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { classifyChannelDrift } from "../domain/classification";
import { APPLIED_MEMBERSHIP_UNAVAILABLE, ChannelDriftError } from "../domain/contracts";
import { LISTING_DIFFERENCES_PAGE_SIZE, listingDifferenceKey, parseListingDifferenceKey } from "../domain/differences";
import type { ComparedValues, ListingDifferenceIdentity } from "../domain/differences";
import { readChannelDriftDetail } from "../read-model/detail";
import { readListingDifferences } from "../read-model/differences";
import type {
  AcceptChannelDrift,
  AcceptedChannelDrift,
  ChannelDriftDecision,
  ChannelDriftObservation,
  ChannelHealthObservationV1,
  ChannelOutboundHold,
  ChannelReconciliationCounts,
  ChannelReconciliationRunResult,
  ChannelReconciliationRuntimeDependencies,
  ChannelReconciliationServices,
  RepushChannelListing,
  SettledListingDifferences,
  SettleListingDifferences,
} from "../domain/contracts";
import { mapChannelDriftToHealthObservation } from "../domain/health";
import {
  applyDriftMemberChanges,
  decodeRetainedDriftGeneration,
  driftMemberChanges,
  inIdentityOrder,
  openListingDifferenceKeeper,
  retainDriftGeneration,
  type DriftGenerationMember,
  type RetainedDriftGeneration,
} from "../domain/generation";
import type { ChannelOutboundKillSwitchPolicyValue } from "../domain/policy";
import {
  readChannelDriftAttentionContribution,
  readChannelDriftDecision,
  readChannelReconciliationMetrics,
  acknowledgeHealthObservations,
  readPendingHealthObservations,
} from "../read-model/queries";
import {
  listDueReconciliationConnectionIds,
  readComparedListings,
  readExpectedReconciliationListings,
  readReconciliationConnection,
  extensionChangedSince,
  indexClaimedMaterial,
  resolveClaimedMaterial,
  type ReconciliationConnectionSource,
  type ReconciliationExpectedListing,
} from "../read-model/source";
import { resolveChannelExternalSaleTarget } from "../read-model/sale-target";
import type {
  ChannelSaleFetchResult,
  ChannelSaleLineV1,
  ChannelStateFetchResult,
  ChannelStateLineV1,
} from "../../publication-port/domain/contracts";
import { OutboundSyncError } from "../../outbound-sync/domain/contracts";
import type { OutboundOperationRecord, OutboundOperationStatusRecord } from "../../outbound-sync/domain/contracts";
import { deriveOutboundRepushOperationId } from "../../outbound-sync/api/store";
import { payloadDigest } from "../../outbound-sync/api/payload-digest";
import { readLatestLiveSnapshotMetadata } from "../../tcgplayer-csv/read-model/queries";
import { evaluateSnapshotAge, SNAPSHOT_AGE_FINDING_ID, SNAPSHOT_AGE_MEMBER_ID } from "../domain/snapshot-age";
import type { SnapshotAgeMetadata } from "../domain/snapshot-age";
import type { ClaimedChannelStateRead } from "../domain/contracts";
import { accountSnapshotPair } from "../domain/pair-accounting";
import { reconciliationIsClean } from "../domain/settlement";
import { readRecordedTcgplayerSaleFacts } from "../../tcgplayer-orders/read-model/recorded-facts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";

const zeroCounts = (): MutableCounts => ({
  listingsReconciled: 0,
  inSync: 0,
  repairable: 0,
  foreignEdit: 0,
  structural: 0,
  sourceUnavailable: 0,
  repairsEnqueued: 0,
  repairsSucceeded: 0,
  missedSaleGaps: 0,
});

type MutableCounts = { -readonly [K in keyof ChannelReconciliationCounts]: ChannelReconciliationCounts[K] };

const RECONCILIATION_RUN_LEASE_MS = 1_800_000;
const RUN_HISTORY_TAIL_LIMIT = 10_000;
const RUN_SNAPSHOT_SCHEMA_VERSION = 1;
/** Listings read, compared and written together, so a run's memory and locks do not grow with the seller's stock. */
const LISTINGS_PER_PAGE = 1_000;
/** Findings one run keeps beside the sale lines it may read. More than this leaves the run incomplete. */
const OPEN_FINDINGS_KEPT = 5_000;
const HEALTH_OBSERVATIONS_PER_DELIVERY = 100;
const HEALTH_FAILURES_PER_DELIVERY = 100;
/** Room for the fields that name the run beside the differences one event records. */
const DRIFT_CHANGES_MAX_BYTES = EVENT_STORE_MAX_PAYLOAD_BYTES - 1_024;

export function createChannelReconciliationRuntime(
  dependencies: ChannelReconciliationRuntimeDependencies,
): ChannelReconciliationServices {
  const now = () => (dependencies.clock?.now() ?? new Date()).toISOString();

  async function reconcileConnection(
    input: Parameters<ChannelReconciliationServices["reconcileConnection"]>[0],
    context: EventStoreContext,
  ): Promise<ChannelReconciliationRunResult> {
    assertPositive(input.sourceAttempt, "sourceAttempt");
    if (input.healthAuthority) {
      if (!/^[a-f0-9]{64}$/.test(input.healthAuthority.policyRevision))
        throw new Error("Invalid current health policy revision.");
      assertPositive(input.healthAuthority.evaluationGeneration, "healthAuthority.evaluationGeneration");
    }
    const connection = await readReconciliationConnection(dependencies.db, input.connectionId);
    if (!connection) throw new Error("Channel Reconciliation connection was not found.");
    assertAccountContext(connection, context);
    if (connection.status === "pending-setup" || connection.status === "disconnected") {
      throw new Error("Channel Reconciliation connection is not eligible for reconciliation.");
    }
    const resolvedPolicy = await dependencies.resolvePolicy();
    const policy = resolvedPolicy.value;
    const killSwitch = await safeKillSwitch(dependencies.resolveKillSwitch);
    const hold = await readChannelOutboundHold({
      connection,
      killSwitch,
      healthHeld: (await dependencies.readHealthHold?.(connection.connectionId)) ?? false,
    });
    const startedAt = now();
    const claim = await claimRun(dependencies, connection, resolvedPolicy.revision, startedAt, context);
    const counts = zeroCounts();
    let listingOnly = false;
    const withRunFence = (write: (db: PgQueryable) => Promise<void>) =>
      withPgTransaction(dependencies.db, async (db) => {
        const owner = await db.query(
          `SELECT 1 FROM channel_reconciliation_state
         WHERE connection_id=$1 AND generation=$2 AND revision=$3 AND state='running' FOR UPDATE`,
          [connection.connectionId, claim.generation, claim.revision],
        );
        if (owner.rows.length !== 1) throw new Error("Claimed reconciliation write lost its run fence.");
        await write(db);
      });
    try {
      const provider = input.registry.get({ providerKey: connection.providerKey, environment: connection.environment });
      const publication = provider?.publication ?? null;
      const snapshotAgeScope = publication?.execution === "claimed" && connection.providerKey === "tcgplayer";
      listingOnly = snapshotAgeScope;
      const heldInline = hold.held && publication?.execution === "inline";
      // Outbound holds must not prevent recovery from locally persisted capture evidence.
      if (hold.held && !snapshotAgeScope && !heldInline) {
        return await finishRun(
          dependencies,
          connection,
          claim,
          "held",
          counts,
          false,
          policy.cadenceMs,
          startedAt,
          context,
        );
      }

      const compared = heldInline
        ? { listings: new Map<string, string | null>(), bounded: false }
        : await readComparedListings(dependencies.db, {
            connectionId: connection.connectionId,
            limit: policy.maxListingsPerRun,
          });
      const comparedExternalListingIds = [...compared.listings.values()].flatMap((identity) => identity ?? []);
      const readPage = (after?: string) =>
        readExpectedReconciliationListings(dependencies.db, {
          connectionId: connection.connectionId,
          limit: LISTINGS_PER_PAGE,
          ...(after === undefined ? {} : { after }),
        });
      const firstPage = heldInline || compared.bounded ? { items: [], bounded: false } : await readPage();
      let unreadable = firstPage.bounded && firstPage.items.length === 0;
      const uncompared = compared.bounded || unreadable;
      let snapshots: readonly SnapshotAgeMetadata[] = [];
      let freshness: ClaimedChannelStateRead["freshness"] = "unknown";
      if (snapshotAgeScope) {
        snapshots = await readLatestLiveSnapshotMetadata(dependencies.db, connection.connectionId);
        const age = evaluateSnapshotAge(snapshots, startedAt, policy.snapshotMaxAgeMs);
        freshness = age.kind === "fresh" ? "current" : age.kind === "stale" ? "stale" : "unknown";
        await withPgTransaction(dependencies.db, async (db) => {
          const owner = await db.query(
            `SELECT 1 FROM channel_reconciliation_state
             WHERE connection_id=$1 AND generation=$2 AND revision=$3 AND state='running' FOR UPDATE`,
            [connection.connectionId, claim.generation, claim.revision],
          );
          if (owner.rows.length !== 1) throw new Error("Snapshot age finding lost its run fence.");
          if (age.kind === "fresh") {
            await closeFinding(db, connection.connectionId, SNAPSHOT_AGE_FINDING_ID, startedAt);
          } else {
            await writeFinding(
              db,
              connection.connectionId,
              SNAPSHOT_AGE_FINDING_ID,
              claim.generation,
              "stale-snapshot",
              null,
              digest(JSON.stringify([age.reason, snapshots])),
              age.reason,
              startedAt,
            );
          }
        });
      }
      let stateResult: ChannelStateFetchResult = { kind: "bounded-unknown", reason: "source-error" };
      if (uncompared) {
        counts.sourceUnavailable += 1;
        stateResult = { kind: "bounded-unknown", reason: "hard-cap" };
      } else if (publication?.execution === "inline" && !heldInline) {
        try {
          stateResult = await publication.fetchChannelState({ connectionId: connection.connectionId });
        } catch {
          stateResult = { kind: "bounded-unknown", reason: "source-error" };
        }
      }
      const readClaimedState =
        connection.providerKey === "tcgplayer" && publication?.execution === "claimed"
          ? dependencies.readClaimedChannelState
          : undefined;
      let claimedMaterial: ReturnType<typeof indexClaimedMaterial> = null;
      let claimedSource: ClaimedChannelStateRead | null = null;
      if (!uncompared && readClaimedState) {
        try {
          const source = await readClaimedState({
            connectionId: connection.connectionId,
            observedAt: startedAt,
            externalListingIds: comparedExternalListingIds,
            snapshots,
            freshness,
          });
          claimedSource = source;
          claimedMaterial = indexClaimedMaterial(connection.connectionId, source);
        } catch {
          claimedMaterial = null;
        }
      }
      const absentByDesign = publication?.execution !== "inline" && !readClaimedState;
      const linkedIdentities = new Set<string>(comparedExternalListingIds);
      const appliedIdentities = new Set<string>(claimedMaterial?.appliedMaterialIdentities?.values() ?? []);
      const managed = (identity: string) => linkedIdentities.has(identity) || appliedIdentities.has(identity);
      let stateComparisonAvailable =
        stateResult.kind === "complete" ||
        (claimedMaterial !== null &&
          [...claimedMaterial.items].every(([identity, item]) => item !== null || !managed(identity)));
      const stateCensusComplete =
        stateResult.kind === "complete" ||
        (stateComparisonAvailable && claimedMaterial?.sourceAuthority.kind === "complete");
      const sourceAuthority: ChannelDriftObservation["sourceAuthority"] =
        claimedMaterial?.sourceAuthority ??
        (absentByDesign
          ? {
              kind: "absent-by-design",
              reason:
                publication?.execution === "claimed"
                  ? "claimed-snapshot-not-installed"
                  : "reconciliation-capability-unregistered",
            }
          : stateResult.kind === "complete"
            ? {
                kind: "complete",
                collectedCount: stateResult.collectedCount,
                authorityTotal: stateResult.authorityTotal,
              }
            : { kind: "declared-incomplete", reason: stateResult.reason });
      const observedByIdentity =
        stateResult.kind === "complete" ? indexObservedState(stateResult.items) : new Map<string, ChannelStateLineV1>();
      const claimedIdentityCounts = new Map<string, number>();
      if (claimedMaterial)
        for (const identity of comparedExternalListingIds)
          claimedIdentityCounts.set(identity, (claimedIdentityCounts.get(identity) ?? 0) + 1);
      const members: DriftGenerationMember[] = [];
      const priorMembers = new Map(claim.driftGeneration?.members.map((member) => [member.identity, member]));
      const keepOpenDifference = openListingDifferenceKeeper(claim.driftGeneration);
      let pairAccountingAvailable = true;
      const drops = new Map<string, number>();
      const resolvedClaimedIdentities = new Set<string>();
      if (claimedSource?.pair && claimedMaterial) {
        const raw = accountSnapshotPair(claimedSource.pair.previousRows, claimedSource.rows, {
          kind: "known",
          quantities: [],
        });
        const needsAccounting = raw.kind === "unknown" || raw.drops.length > 0;
        const sales = needsAccounting
          ? await readRecordedTcgplayerSaleFacts(dependencies.db, {
              connectionId: connection.connectionId,
              accountId: connection.accountId,
              from: claimedSource.pair.from,
              to: claimedSource.pair.to,
              maxLines: policy.maxSaleLinesPerRun,
            })
          : { kind: "known" as const, quantities: [] };
        const accounting = accountSnapshotPair(claimedSource.pair.previousRows, claimedSource.rows, sales);
        pairAccountingAvailable = accounting.kind === "known";
        if (accounting.kind === "known") {
          for (const drop of accounting.drops)
            if (!extensionChangedSince(claimedMaterial, drop.identity, claimedSource.pair.from))
              drops.set(drop.identity, drop.quantity);
          const previousIdentities = new Set(
            claimedSource.pair.previousRows.map((row) =>
              tcgplayerExternalListingId(row.externalKey, row.conditionText),
            ),
          );
          const accounted: string[] = [];
          for (const [identity, item] of claimedMaterial.items) {
            if (!item || !previousIdentities.has(identity) || drops.has(identity)) continue;
            accounted.push(`pair-${digest(identity)}`);
          }
          if (accounted.length > 0)
            await withRunFence((db) =>
              closeFindings(db, connection.connectionId, accounted, startedAt, claim.generation),
            );
        } else counts.sourceUnavailable += 1;
      }

      const compareListings = async (listings: readonly ReconciliationExpectedListing[]) => {
        if (listings.length === 0) return;
        const listingIds = listings.map((listing) => listing.channelListingId);
        const priorRepairs = await readPriorRepairStates(dependencies.db, connection.connectionId, listingIds);
        const priorRepairOperations = new Map(
          (
            await dependencies.outboundSync.readOutboundOperationsByIds({
              connectionId: connection.connectionId,
              operationIds: [
                ...new Set(
                  [...priorRepairs.values()].flatMap((repair) =>
                    repair.repairOperationId === null ? [] : [repair.repairOperationId],
                  ),
                ),
              ],
            })
          ).map((operation) => [operation.operationId, operation]),
        );
        const decisionHistories = await loadDecisionHistories(dependencies, connection.connectionId, listingIds);
        const items: ReconciliationItem[] = [];
        const decisionRevisions = new Map<string, number>();
        const accountedPairs: string[] = [];
        const saleGaps: Readonly<{ identity: string; channelListingId: string }>[] = [];
        for (const listing of listings) {
          const decisionHistory = decisionHistories.get(listing.channelListingId) ?? UNANSWERED;
          let decisionRevision = decisionHistory.version;
          const decision = {
            accepted: decisionHistory.accepted,
            repushRequested: decisionHistory.repushRequested,
            operationId: decisionHistory.lastOperationId,
            connectionId: listing.connectionId,
            channelListingId: listing.channelListingId,
            revision: decisionHistory.version,
          };
          // A link that appeared or moved after the run began was not part of the channel state it read.
          const linkMoved = compared.listings.get(listing.channelListingId) !== listing.externalListingId;
          const resolved = readClaimedState
            ? resolveClaimedMaterial(
                listing,
                linkMoved || (claimedIdentityCounts.get(listing.externalListingId ?? "") ?? 0) > 1
                  ? null
                  : claimedMaterial,
              )
            : linkMoved
              ? {
                  observed: { present: false } as const,
                  sourceAuthority: { kind: "declared-incomplete", reason: "link-changed-during-run" } as const,
                }
              : { observed: resolveObserved(listing, observedByIdentity), sourceAuthority };
          const { observed } = resolved;
          if (observed.present && "materialIdentity" in observed)
            resolvedClaimedIdentities.add(observed.materialIdentity);
          if (listing.externalListingId) {
            observedByIdentity.delete(externalIdentity(listing.externalListingId, listing.externalOfferId));
          }
          const observation: ChannelDriftObservation = {
            connectionId: listing.connectionId,
            channelListingId: listing.channelListingId,
            expectedRevision: listing.expectedRevision,
            expectedPrice: listing.expectedPrice,
            expectedQuantity: listing.expectedQuantity,
            expectedMaterialFingerprint: listing.expectedMaterialFingerprint,
            lastAppliedRevision: listing.lastAppliedRevision,
            acceptedForeignEdit: decision.accepted,
            ...resolved,
          };
          const classification = classifyChannelDrift(observation);
          if (
            resolved.observed.present &&
            "materialIdentity" in resolved.observed &&
            claimedSource?.pair &&
            pairAccountingAvailable
          ) {
            const identity = resolved.observed.materialIdentity;
            const accepted =
              decision.accepted?.observedFingerprint === resolved.observed.fingerprint &&
              decision.accepted.expectedMaterialFingerprint === listing.expectedMaterialFingerprint;
            if (pairAccountingAvailable && !accepted && drops.has(identity)) {
              counts.missedSaleGaps += 1;
              saleGaps.push({ identity, channelListingId: listing.channelListingId });
            } else if (pairAccountingAvailable && claimedSource?.pair) {
              accountedPairs.push(`pair-${digest(identity)}`);
            }
          }
          const memberIdentity = `listing:${listing.channelListingId}`;
          const waiting = classification !== "in-sync";
          if (
            classification !== "source-unavailable" &&
            (waiting ? keepOpenDifference(memberIdentity) : priorMembers.has(memberIdentity))
          )
            members.push({
              identity: memberIdentity,
              kind: classification === "in-sync" ? "foreign-edit" : classification,
              expectedFingerprint: listing.expectedMaterialFingerprint,
              observedFingerprint: observed.present ? observed.fingerprint : null,
              decisionRevision: decisionHistory.version,
              recoveryRequested:
                decisionHistory.repushRequested ||
                decisionHistory.lastRepushRevision >
                  (priorMembers.get(memberIdentity)?.decisionRevision ?? decisionHistory.version),
              settlement: waiting
                ? "open"
                : decision.accepted &&
                    observed.present &&
                    decision.accepted.observedFingerprint === observed.fingerprint &&
                    decision.accepted.expectedMaterialFingerprint === listing.expectedMaterialFingerprint
                  ? "accepted"
                  : "recovered",
            });
          counts.listingsReconciled += 1;
          incrementClassification(counts, classification);
          const priorRepair = priorRepairs.get(listing.channelListingId) ?? null;
          const priorRepairOperation = priorRepair?.repairOperationId
            ? (priorRepairOperations.get(priorRepair.repairOperationId) ?? null)
            : null;
          let repairOperationId: string | null = null;
          let repairSucceededGeneration: number | null = null;

          if (classification === "repairable") {
            const repairGeneration = sameRepairableBasis(priorRepair, listing)
              ? priorRepair.runGeneration
              : claim.generation;
            const operation = await dependencies.outboundSync.enqueueReconciliationRepair({
              ...listing.desired,
              reconciliationRepairId: digest(
                `${listing.connectionId}\0${listing.channelListingId}\0${repairGeneration}\0${listing.expectedMaterialFingerprint}`,
              ),
            });
            repairOperationId = operation?.operationId ?? null;
            if (operation && (operation.status === "pending" || operation.status === "in-flight")) {
              counts.repairsEnqueued += 1;
            }
          } else if (classification === "foreign-edit" && decision.repushRequested && decision.operationId) {
            const consumed = await withPgTransaction(dependencies.db, async (db) => {
              await assertDecisionProjection(db, decision.connectionId, decision.channelListingId, decisionHistory);
              return enqueueDecisionRepush(dependencies, db, decision, context, startedAt);
            });
            if (consumed) {
              counts.repairsEnqueued += 1;
              decisionRevision += 1;
            }
          } else if (
            classification === "in-sync" &&
            sourceAuthority.kind === "complete" &&
            priorRepair?.classification === "repairable" &&
            priorRepair.repairOperationId !== null &&
            priorRepair.repairSucceededGeneration === null &&
            priorRepairOperation?.status === "succeeded" &&
            queuedOperationMatchesDesired(priorRepairOperation, listing)
          ) {
            repairOperationId = priorRepair.repairOperationId;
            repairSucceededGeneration = claim.generation;
            counts.repairsSucceeded += 1;
          }

          if (classification !== "source-unavailable") {
            items.push({ listing, classification, observed, repairOperationId, repairSucceededGeneration });
            decisionRevisions.set(listing.channelListingId, decisionRevision);
          }
        }
        const writeItems = (db: PgQueryable) =>
          writeReconciliationItems(db, connection.connectionId, claim.generation, items, startedAt);
        if (!listingOnly) return writeItems(dependencies.db);
        await withRunFence(async (db) => {
          await assertDecisionRevisions(db, connection.connectionId, decisionRevisions);
          await closeFindings(db, connection.connectionId, accountedPairs, startedAt, claim.generation);
          for (const { identity, channelListingId } of saleGaps)
            await writeFinding(
              db,
              connection.connectionId,
              `pair-${digest(identity)}`,
              claim.generation,
              "persistent-sale-gap",
              channelListingId,
              digest(
                JSON.stringify([
                  snapshots.map((snapshot) => snapshot.snapshotId),
                  claimedSource?.pair?.from,
                  claimedSource?.pair?.to,
                  identity,
                  drops.get(identity),
                ]),
              ),
              "snapshot-quantity-drop-unaccounted",
              startedAt,
            );
          await writeItems(db);
        });
      };
      for (let page = firstPage; ; ) {
        await compareListings(page.items);
        const last = page.items.at(-1);
        if (!page.bounded || !last) break;
        page = await readPage(last.channelListingId);
        if (page.bounded && page.items.length === 0) {
          unreadable = true;
          counts.sourceUnavailable += 1;
        }
      }
      if (unreadable) stateComparisonAvailable = false;

      // Only now has the run read every listing, so what it does not find again below is over.
      await closeTransientFindings(
        dependencies.db,
        connection.connectionId,
        claim.generation,
        stateCensusComplete && !unreadable,
        false,
        startedAt,
      );

      if (stateResult.kind === "complete" && !unreadable) {
        for (const [identity, item] of observedByIdentity) {
          counts.listingsReconciled += 1;
          counts.structural += 1;
          await writeFinding(
            dependencies.db,
            connection.connectionId,
            `state-${digest(identity)}`,
            claim.generation,
            "unmapped-channel-state",
            null,
            item.fingerprint,
            "channel-state-link-not-found",
            startedAt,
          );
        }
      }

      if (claimedMaterial) {
        const matched: string[] = [];
        for (const [identity, item] of claimedMaterial.items) {
          if (linkedIdentities.has(identity)) {
            if (resolvedClaimedIdentities.has(identity)) matched.push(`state-${digest(identity)}`);
            continue;
          }
          // A row Chase Sets never applied is the seller's own listing, not drift.
          if (!appliedIdentities.has(identity)) continue;
          counts.listingsReconciled += 1;
          if (!item) {
            counts.sourceUnavailable += 1;
            continue;
          }
          // Chase Sets withdrew this listing and TCGplayer agrees.
          if (item.quantity === 0) {
            matched.push(`state-${digest(identity)}`);
            continue;
          }
          counts.structural += 1;
          await withRunFence(async (db) =>
            writeFinding(
              db,
              connection.connectionId,
              `state-${digest(identity)}`,
              claim.generation,
              "unmapped-channel-state",
              null,
              item.fingerprint,
              "channel-state-link-not-found",
              startedAt,
            ),
          );
        }
        if (matched.length > 0)
          await withRunFence((db) => closeFindings(db, connection.connectionId, matched, startedAt, claim.generation));
        if (claimedMaterial.appliedMaterialIdentities)
          await withRunFence((db) =>
            closeUnmanagedStateFindings(
              db,
              connection.connectionId,
              [...linkedIdentities, ...appliedIdentities],
              startedAt,
            ),
          );
      }

      if (readClaimedState) stateComparisonAvailable = stateComparisonAvailable && counts.sourceUnavailable === 0;

      let saleComplete = true;
      let saleAuthorityComplete = false;
      let saleSourceAuthority: ChannelDriftObservation["sourceAuthority"] = {
        kind: "declared-incomplete",
        reason: "source-error",
      };
      if (publication?.execution === "inline") {
        let saleResult: ChannelSaleFetchResult;
        try {
          saleResult = await publication.fetchSales({
            connectionId: connection.connectionId,
            since: new Date(Date.parse(startedAt) - policy.saleLookbackMs).toISOString(),
          });
        } catch {
          saleResult = { kind: "bounded-unknown", reason: "source-error" };
        }
        saleComplete = saleResult.kind === "complete" && saleResult.lines.length <= policy.maxSaleLinesPerRun;
        saleSourceAuthority =
          saleComplete && saleResult.kind === "complete"
            ? { kind: "complete", collectedCount: saleResult.collectedCount, authorityTotal: saleResult.authorityTotal }
            : { kind: "declared-incomplete", reason: saleResult.kind === "complete" ? "hard-cap" : saleResult.reason };
        if (saleComplete && saleResult.kind === "complete") {
          saleAuthorityComplete = true;
          for (const line of saleResult.lines) {
            const result = await recordSaleLine(
              dependencies,
              connection,
              line,
              claim.generation,
              policy.backdatingAttentionAfterMs,
              startedAt,
            );
            if (result.gap) counts.missedSaleGaps += 1;
            if (result.structural) counts.structural += 1;
          }
          await closeTransientFindings(
            dependencies.db,
            connection.connectionId,
            claim.generation,
            false,
            true,
            startedAt,
          );
        } else {
          counts.sourceUnavailable += 1;
        }
      }

      const persistentGaps = saleAuthorityComplete
        ? await readPersistentGapFingerprints(
            dependencies.db,
            connection.connectionId,
            claim.generation,
            policy.gapPersistenceRuns,
          )
        : [];
      for (const gapFingerprint of persistentGaps) {
        await ensurePersistentGapFinding(
          dependencies.db,
          connection.connectionId,
          gapFingerprint,
          claim.generation,
          startedAt,
        );
      }

      const openFindingCount = await countOpenFindings(dependencies.db, connection.connectionId);
      let listingSettled =
        !heldInline &&
        stateComparisonAvailable &&
        saleComplete &&
        counts.repairable === 0 &&
        counts.foreignEdit === 0 &&
        counts.structural === 0 &&
        counts.sourceUnavailable === 0 &&
        openFindingCount === 0;
      let clean = reconciliationIsClean({ listingOnly, listingSettled, salesAuthorityComplete: saleAuthorityComplete });
      const findingLimit = OPEN_FINDINGS_KEPT + policy.maxSaleLinesPerRun + 2;
      const findings = await dependencies.db.query<{
        finding_id: string;
        fingerprint: string;
        open: boolean;
        kind: string;
      }>(
        `SELECT finding_id,fingerprint,open,kind FROM channel_reconciliation_findings
         WHERE connection_id=$1 AND (open OR finding_id=ANY($3::text[])) ORDER BY finding_id LIMIT $2`,
        [
          connection.connectionId,
          findingLimit + 1,
          (claim.driftGeneration?.members ?? [])
            .filter((member) => member.identity.startsWith("finding:"))
            .map((member) => member.identity.slice("finding:".length)),
        ],
      );
      if (findings.rows.length > findingLimit) {
        counts.sourceUnavailable += 1;
        listingSettled = false;
        clean = false;
      }
      members.push(
        ...findings.rows.map(
          (finding): DriftGenerationMember => ({
            identity: `finding:${finding.finding_id}`,
            kind: "structural",
            expectedFingerprint: null,
            observedFingerprint: finding.fingerprint,
            settlement: finding.open ? "open" : "recovered",
            decisionRevision: 0,
            recoveryRequested: false,
          }),
        ),
      );
      for (const [identity, complete] of [
        ["source:state", stateComparisonAvailable],
        ["source:sales", saleAuthorityComplete],
      ] as const) {
        if (listingOnly && identity === "source:sales") continue;
        if (heldInline && identity === "source:state") continue;
        if (
          heldInline ||
          complete ||
          snapshotAgeScope ||
          !claim.driftGeneration ||
          claim.driftGeneration.resolution !== null
        )
          members.push({
            identity,
            kind: "source-unavailable",
            expectedFingerprint: null,
            observedFingerprint: null,
            settlement: complete ? "recovered" : "open",
            decisionRevision: 0,
            recoveryRequested: false,
          });
      }
      const snapshotAgeAttention =
        snapshotAgeScope &&
        (findings.rows.some((finding) => finding.kind === "stale-snapshot" && finding.open) ||
          claim.driftGeneration?.members.some((member) => member.identity === SNAPSHOT_AGE_MEMBER_ID) === true);
      if (snapshotAgeScope) {
        const observedIdentities = new Set(members.map((member) => member.identity));
        const everyListingCompared = !uncompared && !unreadable;
        members.push(
          ...(claim.driftGeneration?.members ?? [])
            .filter((member) => member.kind !== "source-unavailable" && !observedIdentities.has(member.identity))
            // A listing Chase Sets no longer manages has nothing left to settle.
            .map((member) =>
              everyListingCompared &&
              member.identity.startsWith("listing:") &&
              !compared.listings.has(member.identity.slice("listing:".length))
                ? { ...member, settlement: "recovered" as const }
                : member,
            ),
        );
      }
      if (heldInline) {
        const observedIdentities = new Set(members.map((member) => member.identity));
        members.push(
          ...(claim.driftGeneration?.members ?? []).filter((member) => !observedIdentities.has(member.identity)),
        );
      }
      const driftGeneration =
        absentByDesign && !snapshotAgeAttention
          ? claim.driftGeneration
          : retainDriftGeneration(claim.driftGeneration, members, listingOnly ? listingSettled : clean, listingOnly);
      listingSettled = listingSettled && (!driftGeneration || driftGeneration.resolution !== null);
      clean = clean && (!driftGeneration || driftGeneration.resolution !== null);
      // A claimed channel's health is whether its Live evidence is usable. A newer Live export restores that by
      // itself; a listing difference does not, so differences stay visible without stopping the seller's channel.
      const liveEvidenceUsable =
        freshness === "current" &&
        !unreadable &&
        (!readClaimedState ||
          compared.bounded ||
          claimedMaterial !== null ||
          (claimedSource?.sourceAuthority.kind === "declared-incomplete" &&
            claimedSource.sourceAuthority.reason === APPLIED_MEMBERSHIP_UNAVAILABLE));
      const openDrift = input.healthAuthority?.reasons?.find((reason) => reason.reasonCode === "drift");
      const health =
        input.healthAuthority &&
        (!absentByDesign || snapshotAgeAttention) &&
        (snapshotAgeScope ||
          (heldInline
            ? counts.structural + counts.sourceUnavailable > 0 || persistentGaps.length > 0
            : clean ||
              counts.repairable + counts.foreignEdit + counts.structural + counts.sourceUnavailable > 0 ||
              !stateComparisonAvailable ||
              persistentGaps.length > 0 ||
              driftGeneration?.resolution === null))
          ? mapChannelDriftToHealthObservation({
              connectionId: connection.connectionId,
              runGeneration: claim.generation,
              sourceAttempt: input.sourceAttempt,
              resultOrdinal: 1,
              ...input.healthAuthority,
              classification: !snapshotAgeScope && clean ? "in-sync" : "source-unavailable",
              listingSettled: snapshotAgeScope && liveEvidenceUsable,
              sourceAuthority: heldInline ? saleSourceAuthority : sourceAuthority,
              // Live evidence keeps one fingerprint per connection. A success must name the failure it closes,
              // including one recorded before that fingerprint existed.
              materialFingerprint: snapshotAgeScope
                ? ((liveEvidenceUsable ? openDrift?.fingerprint : undefined) ??
                  digest(`live-evidence:${connection.connectionId}`))
                : (driftGeneration?.fingerprint ?? digest(`connection:${connection.connectionId}`)),
              occurredAt: startedAt,
              snapshotAgeAttention,
            })
          : null;
      const state =
        heldInline && !saleComplete
          ? "bounded-unknown"
          : hold.held
            ? "held"
            : stateComparisonAvailable && saleComplete
              ? "completed"
              : "bounded-unknown";
      // Awaited here, so a run that cannot be stored is closed below instead of keeping its claim.
      return await finishRun(
        dependencies,
        connection,
        claim,
        state,
        counts,
        clean,
        policy.cadenceMs,
        startedAt,
        context,
        driftGeneration,
        health,
        listingOnly,
      );
    } catch (error) {
      warnReconciliationFailure(
        "a channel comparison could not be finished",
        { connectionId: connection.connectionId },
        error,
      );
      return finishRun(
        dependencies,
        connection,
        claim,
        "bounded-unknown",
        counts,
        false,
        policy.cadenceMs,
        startedAt,
        context,
        claim.driftGeneration,
        null,
        listingOnly,
      );
    }
  }

  return {
    reconcileConnection,
    reconcileDueConnections: async (input, contextForAccount) => {
      const current = now();
      const ids = await listDueReconciliationConnectionIds(dependencies.db, {
        now: current,
        limit: input.limit ?? 100,
      });
      const results: ChannelReconciliationRunResult[] = [];
      for (const connectionId of ids) {
        const connection = await readReconciliationConnection(dependencies.db, connectionId);
        if (!connection) continue;
        try {
          results.push(
            await reconcileConnection(
              {
                connectionId,
                registry: input.registry,
                sourceAttempt: input.sourceAttempt,
                healthAuthority: input.readConnectionHealth
                  ? (await input.readConnectionHealth({ connectionId, accountId: connection.accountId })).health
                  : (input.healthAuthority ?? null),
              },
              contextForAccount(connection.accountId),
            ),
          );
        } catch (error) {
          // A connection that cannot be claimed/finalized must not starve later due connections.
          warnReconciliationFailure("a channel comparison was not recorded", { connectionId }, error);
        }
      }
      return results;
    },
    acceptChannelDrift: (input, context) => decideDrift(dependencies, "accept", input, context, now()),
    repushChannelListing: (input, context) => decideDrift(dependencies, "repush", input, context, now()),
    readListingDifferences: (input) => readListingDifferences(dependencies.db, input),
    settleListingDifferences: (input, context) => settleListingDifferences(dependencies, input, context, now()),
    readChannelDriftDecision: (input) => readChannelDriftDecision(dependencies.db, input),
    readChannelDriftDetail: (input) => readChannelDriftDetail(dependencies.db, input),
    readChannelDriftAttentionContribution: (input) => readChannelDriftAttentionContribution(dependencies.db, input),
    readChannelReconciliationMetrics: (input) => readChannelReconciliationMetrics(dependencies.db, input),
    readPendingHealthObservations: (input) => readPendingHealthObservations(dependencies.db, input),
    deliverHealthObservations: async (health, contextForAccount) => {
      let consumed = 0;
      const failures: unknown[] = [];
      // Connections whose oldest result cannot be delivered now. The rest of theirs wait behind it, in order.
      const waiting = new Set<string>();
      for (
        let more = true;
        more && consumed < HEALTH_OBSERVATIONS_PER_DELIVERY && failures.length < HEALTH_FAILURES_PER_DELIVERY;
      ) {
        const pending = await readPendingHealthObservations(dependencies.db, {
          limit: HEALTH_OBSERVATIONS_PER_DELIVERY,
          exceptConnectionIds: [...waiting],
        });
        more = pending.length === HEALTH_OBSERVATIONS_PER_DELIVERY;
        for (const observation of pending) {
          const { connectionId, sourceWorkId, sourceAttempt, resultOrdinal } = observation;
          if (waiting.has(connectionId)) continue;
          if (failures.length >= HEALTH_FAILURES_PER_DELIVERY) break;
          const fail = (error: unknown) => {
            failures.push(error);
            warnReconciliationFailure("a health result was not delivered", { connectionId, sourceWorkId }, error);
          };
          try {
            const connection = await readReconciliationConnection(dependencies.db, connectionId);
            const result = connection
              ? await health.submitObservation(observation, contextForAccount(connection.accountId))
              : null;
            if (!result || result.outcome === "policy-unavailable") {
              waiting.add(connectionId);
              continue;
            }
            // Health keeps the result it already has for this run, so sending this one again can never succeed.
            if (result.outcome === "conflicting-terminal")
              fail(
                new Error(
                  `Conflicting reconciliation health delivery. Connection ${connectionId}, work ${sourceWorkId}.`,
                ),
              );
            consumed += (
              await acknowledgeHealthObservations(dependencies.db, {
                observations: [{ sourceWorkId, sourceAttempt, resultOrdinal }],
                consumedAt: now(),
              })
            ).consumed;
          } catch (error) {
            fail(error);
            waiting.add(connectionId);
          }
        }
      }
      if (failures.length) throw failures[0];
      return { consumed };
    },
    acknowledgeHealthObservations: (input) =>
      acknowledgeHealthObservations(dependencies.db, { ...input, consumedAt: now() }),
  };
}

/** Leaves out the message, which can repeat what a provider answered. */
function warnReconciliationFailure(
  what: string,
  subject: Readonly<{ connectionId: string; sourceWorkId?: string }>,
  error: unknown,
): void {
  const code = (error as Readonly<{ code?: unknown }> | null)?.code;
  console.warn(`[channels] ${what}`, {
    ...subject,
    errorName: error instanceof Error ? error.name : "unknown",
    errorCode: typeof code === "string" && /^[\w-]{1,64}$/.test(code) ? code : null,
  });
}

export async function readChannelOutboundHold(
  input: Readonly<{
    connection: Pick<ReconciliationConnectionSource, "connectionId" | "providerKey" | "status">;
    killSwitch: ChannelOutboundKillSwitchPolicyValue | null;
    healthHeld: boolean;
  }>,
): Promise<ChannelOutboundHold> {
  const sources: ChannelOutboundHold["sources"][number][] = [];
  if (input.connection.status === "paused") sources.push("seller-pause");
  if (input.healthHeld) sources.push("health");
  if (
    input.killSwitch === null ||
    input.killSwitch.heldConnectionIds.includes(input.connection.connectionId) ||
    input.killSwitch.heldProviderKeys.includes(input.connection.providerKey)
  ) {
    sources.push("operator-kill");
  }
  return { held: sources.length > 0, sources };
}

async function claimRun(
  dependencies: ChannelReconciliationRuntimeDependencies,
  connection: ReconciliationConnectionSource,
  policyRevision: number,
  startedAt: string,
  context: EventStoreContext,
): Promise<
  Readonly<{
    generation: number;
    revision: number;
    runFingerprint: string;
    streamVersion: number;
    policyRevision: number;
    driftGeneration: RetainedDriftGeneration | null;
  }>
> {
  const history = await loadRunHistory(dependencies, connection);
  if (
    history.state === "running" &&
    history.leaseExpiresAt !== null &&
    Date.parse(history.leaseExpiresAt) > Date.parse(startedAt)
  ) {
    throw new Error("Channel Reconciliation run is already claimed.");
  }
  const recovering = history.state === "running";
  const generation = history.generation + 1;
  const runFingerprint = digest(`${connection.connectionId}\0${generation}\0${policyRevision}`);
  const leaseExpiresAt = new Date(Date.parse(startedAt) + RECONCILIATION_RUN_LEASE_MS).toISOString();
  return withPgTransaction(dependencies.db, async (db) => {
    const empty = JSON.stringify(zeroCounts());
    await db.query(
      `INSERT INTO channel_reconciliation_state
         (connection_id,account_id,provider_key,environment,state,generation,revision,run_fingerprint,
          cadence_policy_revision,next_due_at,last_clean_run_at,counts,updated_at)
       VALUES ($1,$2,$3,$4,'idle',0,1,NULL,$5,$6,NULL,$7::jsonb,$6)
       ON CONFLICT (connection_id) DO NOTHING`,
      [
        connection.connectionId,
        connection.accountId,
        connection.providerKey,
        connection.environment,
        policyRevision,
        startedAt,
        empty,
      ],
    );
    const current = await db.query<{
      generation: string | number;
      revision: string | number;
      state: string;
      run_fingerprint: string | null;
      lease_expires_at: Date | string | null;
      cadence_policy_revision: string | number;
      drift_generation: unknown;
    }>(
      `SELECT generation,revision,state,run_fingerprint,lease_expires_at,cadence_policy_revision,drift_generation
       FROM channel_reconciliation_state WHERE connection_id=$1 FOR UPDATE`,
      [connection.connectionId],
    );
    const row = current.rows[0]!;
    if (
      Number(row.generation) !== history.generation ||
      row.state !== history.state ||
      row.run_fingerprint !== history.runFingerprint ||
      JSON.stringify(decodeRetainedDriftGeneration(row.drift_generation)) !== JSON.stringify(history.driftGeneration) ||
      databaseInstant(row.lease_expires_at) !== history.leaseExpiresAt ||
      (history.generation > 0 && Number(row.cadence_policy_revision) !== history.policyRevision)
    ) {
      throw new Error("Channel Reconciliation run projection does not match its event history.");
    }
    const updated = await db.query<{ revision: string | number }>(
      `UPDATE channel_reconciliation_state SET state='running',generation=$2,revision=revision+1,
         run_fingerprint=$3,lease_expires_at=$9,cadence_policy_revision=$4,updated_at=$5
       WHERE connection_id=$1 AND generation=$6 AND revision=$7 AND state=$8
         AND run_fingerprint IS NOT DISTINCT FROM $10
         AND lease_expires_at IS NOT DISTINCT FROM $11::timestamptz
       RETURNING revision`,
      [
        connection.connectionId,
        generation,
        runFingerprint,
        policyRevision,
        startedAt,
        row.generation,
        row.revision,
        row.state,
        leaseExpiresAt,
        history.runFingerprint,
        history.leaseExpiresAt,
      ],
    );
    if (!updated.rows[0]) throw new Error("Channel Reconciliation run claim lost its generation fence.");
    await dependencies.eventStore.appendToStreamInTransaction(db, {
      streamId: runStreamId(connection.connectionId),
      expectedVersion: history.version === 0 ? "no_stream" : history.version,
      context,
      wakeSourceContextName: "channels",
      events: [
        ...(recovering
          ? [
              {
                eventType: "channels.channel-reconciliation.finished",
                payload: {
                  connectionId: connection.connectionId,
                  generation: history.generation,
                  runFingerprint: history.runFingerprint!,
                  state: "bounded-unknown",
                  counts: zeroCounts(),
                  clean: false,
                  completedAt: startedAt,
                },
              },
            ]
          : []),
        {
          eventType: "channels.channel-reconciliation.due",
          payload: {
            connectionId: connection.connectionId,
            generation,
            runFingerprint,
            cadencePolicyRevision: policyRevision,
            dueAt: startedAt,
          },
        },
        {
          eventType: "channels.channel-reconciliation.started",
          payload: {
            connectionId: connection.connectionId,
            generation,
            runFingerprint,
            cadencePolicyRevision: policyRevision,
            startedAt,
            leaseExpiresAt,
          },
        },
      ],
    });
    if (recovering) {
      await db.query(
        `INSERT INTO channel_reconciliation_metrics
           (connection_id,account_id,run_generation,completed_at,run_state,clean,counts)
         VALUES ($1,$2,$3,$4,'bounded-unknown',false,$5::jsonb) ON CONFLICT DO NOTHING`,
        [connection.connectionId, connection.accountId, history.generation, startedAt, JSON.stringify(zeroCounts())],
      );
    }
    return {
      generation,
      revision: Number(updated.rows[0].revision),
      runFingerprint,
      streamVersion: history.version + (recovering ? 3 : 2),
      policyRevision,
      driftGeneration: history.driftGeneration,
    };
  });
}

async function finishRun(
  dependencies: ChannelReconciliationRuntimeDependencies,
  connection: ReconciliationConnectionSource,
  claim: Readonly<{
    generation: number;
    revision: number;
    runFingerprint: string;
    streamVersion: number;
    policyRevision: number;
    driftGeneration: RetainedDriftGeneration | null;
  }>,
  state: ChannelReconciliationRunResult["state"],
  counts: MutableCounts,
  clean: boolean,
  cadenceMs: number,
  completedAt: string,
  context: EventStoreContext,
  driftGeneration: RetainedDriftGeneration | null = claim.driftGeneration,
  health: ChannelHealthObservationV1 | null = null,
  listingOnly = false,
): Promise<ChannelReconciliationRunResult> {
  const run = {
    connectionId: connection.connectionId,
    generation: claim.generation,
    runFingerprint: claim.runFingerprint,
  };
  const finished = { ...run, state, counts: { ...counts }, clean, completedAt };
  let events: Readonly<{ eventType: string; payload: JsonObject }>[] = [
    { eventType: "channels.channel-reconciliation.finished", payload: { ...finished, driftGeneration } },
  ];
  // A seller can have more differences than one event holds. Such a run records what it changed instead.
  if (
    driftGeneration &&
    Buffer.byteLength(JSON.stringify(events[0]!.payload), "utf8") > EVENT_STORE_MAX_PAYLOAD_BYTES
  ) {
    const parts = driftMemberChanges(claim.driftGeneration, driftGeneration, DRIFT_CHANGES_MAX_BYTES);
    const { generation, fingerprint, resolution } = driftGeneration;
    const unchanged =
      parts.length === 0 &&
      claim.driftGeneration?.generation === generation &&
      claim.driftGeneration.resolution === resolution;
    driftGeneration = unchanged
      ? claim.driftGeneration
      : { ...driftGeneration, members: inIdentityOrder(driftGeneration.members) };
    events = [
      ...parts.map((changes) => ({
        eventType: "channels.channel-reconciliation.drift-changed",
        payload: { ...run, ...changes },
      })),
      {
        eventType: "channels.channel-reconciliation.finished",
        payload: unchanged ? finished : { ...finished, driftSummary: { generation, fingerprint, resolution } },
      },
    ];
  }
  await withPgTransaction(dependencies.db, async (db) => {
    const result = await db.query(
      `UPDATE channel_reconciliation_state SET state=$3,revision=revision+1,counts=$4::jsonb,lease_expires_at=NULL,
         next_due_at=$5,last_clean_run_at=CASE WHEN $11 THEN NULL WHEN $6 THEN $7 ELSE last_clean_run_at END,updated_at=$7,
         drift_generation=$10::jsonb
       WHERE connection_id=$1 AND generation=$2 AND revision=$8 AND state='running' AND run_fingerprint=$9`,
      [
        connection.connectionId,
        claim.generation,
        state,
        JSON.stringify(counts),
        new Date(Date.parse(completedAt) + cadenceMs).toISOString(),
        clean,
        completedAt,
        claim.revision,
        claim.runFingerprint,
        JSON.stringify(driftGeneration),
        listingOnly,
      ],
    );
    if (Number(result.rowCount ?? 0) !== 1)
      throw new Error("Channel Reconciliation completion lost its generation fence.");
    if (driftGeneration?.resolution)
      await writeAttentionResolution(
        db,
        connection.connectionId,
        driftGeneration.generation,
        driftGeneration.fingerprint,
        driftGeneration.resolution,
        completedAt,
      );
    if (health) await writeHealthObservation(db, health);
    await db.query(
      `INSERT INTO channel_reconciliation_metrics
         (connection_id,account_id,run_generation,completed_at,run_state,clean,counts)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING`,
      [
        connection.connectionId,
        connection.accountId,
        claim.generation,
        completedAt,
        state,
        clean,
        JSON.stringify(counts),
      ],
    );
    await dependencies.eventStore.appendToStreamInTransaction(db, {
      streamId: runStreamId(connection.connectionId),
      expectedVersion: claim.streamVersion,
      context,
      wakeSourceContextName: "channels",
      events,
    });
  });
  await saveRunSnapshot(dependencies, connection.connectionId, {
    version: claim.streamVersion + events.length,
    generation: claim.generation,
    state,
    runFingerprint: claim.runFingerprint,
    leaseExpiresAt: null,
    policyRevision: claim.policyRevision,
    driftGeneration,
  });
  return { connectionId: connection.connectionId, generation: claim.generation, state, counts, clean };
}

/** Another change to the listing is already waiting to be sent, so this request was not queued. */
class RepushNotQueuedError extends Error {
  constructor() {
    super("Channel Drift repush could not enqueue its matching operation.");
  }
}

/**
 * Answers each difference on its own, so one that moved on never blocks the rest. The operation identity comes from
 * the difference itself: sending the same answer again settles nothing twice.
 */
async function settleListingDifferences(
  dependencies: ChannelReconciliationRuntimeDependencies,
  input: SettleListingDifferences,
  context: EventStoreContext,
  occurredAt: string,
): Promise<SettledListingDifferences> {
  if (
    (input.decision !== "keep" && input.decision !== "restore") ||
    input.keys.length < 1 ||
    input.keys.length > LISTING_DIFFERENCES_PAGE_SIZE ||
    new Set(input.keys).size !== input.keys.length
  )
    throw new ChannelDriftError("invalid-command");
  const differences = input.keys.map(parseListingDifferenceKey);
  const connection = await readReconciliationConnection(dependencies.db, input.connectionId);
  if (
    !connection ||
    connection.accountId !== String(context.audit.forAccountId) ||
    connection.status === "disconnected"
  )
    throw new ChannelDriftError("not-found");
  let settled = 0;
  let changed = 0;
  for (const difference of differences) {
    const command = {
      connectionId: input.connectionId,
      channelListingId: difference.channelListingId,
      expectedDecisionRevision: difference.decisionRevision,
      operationId: `difference-${digest(JSON.stringify([input.decision, input.connectionId, listingDifferenceKey(difference)]))}`,
    };
    try {
      if (input.decision === "keep")
        await decideDrift(
          dependencies,
          "accept",
          {
            ...command,
            observedFingerprint: difference.observedFingerprint,
            expectedMaterialFingerprint: difference.expectedMaterialFingerprint,
          },
          context,
          occurredAt,
          difference,
        );
      else await decideDrift(dependencies, "repush", command, context, occurredAt, difference);
      settled += 1;
    } catch (error) {
      if (!movedOn(error)) throw error;
      changed += 1;
    }
  }
  return { settled, changed };
}

function movedOn(error: unknown): boolean {
  return (
    error instanceof RepushNotQueuedError ||
    (error instanceof OutboundSyncError && error.code === "stale-fence") ||
    (error instanceof ChannelDriftError &&
      ["stale-decision", "stale-fingerprints", "ineligible", "not-found"].includes(error.code))
  );
}

async function decideDrift(
  dependencies: ChannelReconciliationRuntimeDependencies,
  kind: "accept" | "repush",
  input: AcceptChannelDrift | RepushChannelListing,
  context: EventStoreContext,
  occurredAt: string,
  /** The difference the seller saw. It must still be the one between the channel and what Chase Sets wants now. */
  seen?: Pick<ListingDifferenceIdentity, "observedFingerprint" | "expectedMaterialFingerprint">,
): Promise<ChannelDriftDecision> {
  assertDecisionInput(input, kind);
  const owner = await readReconciliationConnection(dependencies.db, input.connectionId);
  if (!owner || owner.accountId !== String(context.audit.forAccountId)) throw new ChannelDriftError("not-found");
  const ownedInput = {
    accountId: owner.accountId,
    connectionId: input.connectionId,
    channelListingId: input.channelListingId,
  };
  await readChannelDriftDecision(dependencies.db, ownedInput);
  const commandFingerprint = digest(JSON.stringify({ kind, ...input }));
  return withPgTransaction(dependencies.db, async (db) => {
    const connection = await readReconciliationConnection(db, input.connectionId);
    if (!connection || connection.accountId !== owner.accountId || connection.status === "disconnected")
      throw new ChannelDriftError("not-found");
    assertAccountContext(connection, context);
    await readChannelDriftDecision(db, ownedInput);
    const generation = await db.query<{ drift_generation: unknown }>(
      `SELECT drift_generation FROM channel_reconciliation_state
       WHERE connection_id=$1 AND account_id=$2 FOR SHARE`,
      [input.connectionId, owner.accountId],
    );
    const item = await db.query<{
      classification: string;
      observed_fingerprint: string | null;
      expected_material_fingerprint: string;
      run_generation: string | number;
    }>(
      `SELECT classification,observed_fingerprint,expected_material_fingerprint,run_generation
       FROM channel_reconciliation_items WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE`,
      [input.connectionId, input.channelListingId],
    );
    if (!item.rows[0]) throw new ChannelDriftError("not-found");
    const history = await loadDecisionHistory(
      {
        ...dependencies,
        eventStore: createChannelsEventStore({
          pool: { query: db.query.bind(db), connect: dependencies.db.connect.bind(dependencies.db) },
        }),
      },
      input.connectionId,
      input.channelListingId,
    );
    const replay = await db.query<{ command_fingerprint: string; resulting_revision: string | number }>(
      `SELECT command_fingerprint,resulting_revision FROM channel_drift_decision_operations WHERE operation_id=$1`,
      [input.operationId],
    );
    if (replay.rows[0]) {
      if (replay.rows[0].command_fingerprint !== commandFingerprint) {
        throw new ChannelDriftError("operation-reused");
      }
      if (history.operationFingerprints.get(input.operationId) !== decisionInputFingerprint(kind, input)) {
        throw new ChannelDriftError("unavailable");
      }
      const resultingRevision = Number(replay.rows[0].resulting_revision);
      const enqueuedReplay =
        kind === "repush" &&
        history.lastOperationId === input.operationId &&
        !history.repushRequested &&
        history.lastRepushRevision === resultingRevision &&
        history.version === resultingRevision + 1;
      if (resultingRevision !== history.version && !enqueuedReplay) throw new ChannelDriftError("stale-decision");
      await assertDecisionProjection(db, input.connectionId, input.channelListingId, history);
      if (kind === "repush" && history.repushRequested && history.lastOperationId === input.operationId) {
        const enqueued = await enqueueDecisionRepush(
          dependencies,
          db,
          await readChannelDriftDecision(db, ownedInput),
          context,
          occurredAt,
        );
        if (!enqueued) throw new RepushNotQueuedError();
      }
      return readChannelDriftDecision(db, ownedInput);
    }
    if (history.version !== input.expectedDecisionRevision) {
      throw new ChannelDriftError("stale-decision");
    }
    if (
      item.rows[0].classification !== "foreign-edit" ||
      !/^[a-f0-9]{64}$/.test(item.rows[0].observed_fingerprint ?? "") ||
      !/^[a-f0-9]{64}$/.test(item.rows[0].expected_material_fingerprint)
    ) {
      throw new ChannelDriftError("ineligible");
    }
    if (seen) {
      const wanted = await db.query(
        `SELECT 1 FROM channels_channel_listing_links
         WHERE connection_id=$1 AND channel_listing_id=$2 AND last_desired_state_hash=$3 FOR SHARE`,
        [input.connectionId, input.channelListingId, seen.expectedMaterialFingerprint],
      );
      if (wanted.rows.length !== 1) throw new ChannelDriftError("stale-fingerprints");
    }
    const reviewed = kind === "accept" ? (input as AcceptChannelDrift) : seen;
    if (
      reviewed &&
      (item.rows[0].observed_fingerprint !== reviewed.observedFingerprint ||
        item.rows[0].expected_material_fingerprint !== reviewed.expectedMaterialFingerprint)
    )
      throw new ChannelDriftError("stale-fingerprints");
    if (
      !decodeRetainedDriftGeneration(generation.rows[0]?.drift_generation ?? null)?.members.some(
        (member) =>
          member.identity === `listing:${input.channelListingId}` &&
          member.kind === "foreign-edit" &&
          member.settlement === "open" &&
          member.observedFingerprint === item.rows[0]!.observed_fingerprint &&
          member.expectedFingerprint === item.rows[0]!.expected_material_fingerprint,
      )
    )
      throw new ChannelDriftError("ineligible");
    await db.query(
      `INSERT INTO channel_drift_decisions
         (connection_id,channel_listing_id,revision,accepted_observed_fingerprint,
          accepted_expected_material_fingerprint,accepted_at_run_generation,repush_requested,last_operation_id,updated_at)
       VALUES ($1,$2,0,NULL,NULL,NULL,false,NULL,$3) ON CONFLICT DO NOTHING`,
      [input.connectionId, input.channelListingId, occurredAt],
    );
    await assertDecisionProjection(db, input.connectionId, input.channelListingId, history);
    const eventType = kind === "accept" ? "channels.channel-drift.accepted" : "channels.channel-drift.repush-requested";
    const eventPayload =
      kind === "accept" ? { ...input, acceptedAtRunGeneration: Number(item.rows[0].run_generation) } : { ...input };
    await dependencies.eventStore.appendToStreamInTransaction(db, {
      streamId: decisionStreamId(input.connectionId, input.channelListingId),
      expectedVersion: history.version === 0 ? "no_stream" : history.version,
      context,
      wakeSourceContextName: "channels",
      events: [{ eventType, payload: eventPayload }],
    });
    const nextRevision = history.version + 1;
    const updated =
      kind === "accept"
        ? await db.query(
            `UPDATE channel_drift_decisions SET revision=$4,accepted_observed_fingerprint=$5,
               accepted_expected_material_fingerprint=$6,accepted_at_run_generation=$7,
               repush_requested=false,last_operation_id=$8,updated_at=$9
             WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3`,
            [
              input.connectionId,
              input.channelListingId,
              input.expectedDecisionRevision,
              nextRevision,
              (input as AcceptChannelDrift).observedFingerprint,
              (input as AcceptChannelDrift).expectedMaterialFingerprint,
              item.rows[0].run_generation,
              input.operationId,
              occurredAt,
            ],
          )
        : await db.query(
            `UPDATE channel_drift_decisions SET revision=$4,accepted_observed_fingerprint=NULL,
               accepted_expected_material_fingerprint=NULL,accepted_at_run_generation=NULL,
               repush_requested=true,last_operation_id=$5,updated_at=$6
             WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3`,
            [
              input.connectionId,
              input.channelListingId,
              input.expectedDecisionRevision,
              nextRevision,
              input.operationId,
              occurredAt,
            ],
          );
    if (Number(updated.rowCount ?? 0) !== 1) throw new ChannelDriftError("stale-decision");
    await db.query(
      `INSERT INTO channel_drift_decision_operations
         (operation_id,connection_id,channel_listing_id,command_kind,command_fingerprint,resulting_revision,recorded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        input.operationId,
        input.connectionId,
        input.channelListingId,
        kind,
        commandFingerprint,
        nextRevision,
        occurredAt,
      ],
    );
    if (kind === "repush") {
      const enqueued = await enqueueDecisionRepush(
        dependencies,
        db,
        await readChannelDriftDecision(db, ownedInput),
        context,
        occurredAt,
      );
      if (!enqueued) throw new RepushNotQueuedError();
    }
    return readChannelDriftDecision(db, ownedInput);
  }).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error !== null &&
      Reflect.get(error, "code") === "23505" &&
      Reflect.get(error, "constraint") === "channel_drift_decision_operations_pkey"
    )
      throw new ChannelDriftError("operation-reused");
    throw error;
  });
}

function resolveObserved(
  listing: ReconciliationExpectedListing,
  observed: ReadonlyMap<string, ChannelStateLineV1>,
): ChannelDriftObservation["observed"] {
  if (!listing.externalListingId) return { present: false };
  const item = observed.get(externalIdentity(listing.externalListingId, listing.externalOfferId));
  return item
    ? {
        present: true,
        revision: item.revision,
        price: item.price,
        quantity: item.quantity,
        fingerprint: item.fingerprint,
      }
    : { present: false };
}

function indexObservedState(items: readonly ChannelStateLineV1[]): Map<string, ChannelStateLineV1> {
  return new Map(items.map((item) => [externalIdentity(item.externalListingId, item.externalOfferId), item]));
}

function externalIdentity(listingId: string, offerId: string | null): string {
  return `${listingId}\0${offerId ?? ""}`;
}

type ReconciliationItem = Readonly<{
  listing: ReconciliationExpectedListing;
  classification: ReturnType<typeof classifyChannelDrift>;
  observed: ChannelDriftObservation["observed"];
  repairOperationId: string | null;
  repairSucceededGeneration: number | null;
}>;

/** Records what a run found. A listing found just as before is left alone, so an unchanged store costs no writes. */
async function writeReconciliationItems(
  db: PgQueryable,
  connectionId: string,
  generation: number,
  items: readonly ReconciliationItem[],
  updatedAt: string,
): Promise<void> {
  if (items.length === 0) return;
  await db.query(
    `INSERT INTO channel_reconciliation_items
       (connection_id,channel_listing_id,listing_id,run_generation,classification,observed_fingerprint,
        expected_material_fingerprint,repair_operation_id,repair_succeeded_generation,settled,updated_at,revision,
        compared_values)
     SELECT $1,found.channel_listing_id,found.listing_id,$2,found.classification,found.observed_fingerprint,
       found.expected_material_fingerprint,found.repair_operation_id,found.repair_succeeded_generation,found.settled,
       $3,1,found.compared_values
     FROM jsonb_to_recordset($4::jsonb) AS found(channel_listing_id text,listing_id text,classification text,
       observed_fingerprint text,expected_material_fingerprint text,repair_operation_id text,
       repair_succeeded_generation bigint,settled boolean,compared_values jsonb)
     WHERE EXISTS (SELECT 1 FROM channel_reconciliation_state
       WHERE connection_id=$1 AND generation=$2 AND state='running')
     ON CONFLICT (connection_id,channel_listing_id) DO UPDATE SET listing_id=EXCLUDED.listing_id,
       run_generation=CASE
         WHEN channel_reconciliation_items.classification=EXCLUDED.classification
          AND channel_reconciliation_items.observed_fingerprint IS NOT DISTINCT FROM EXCLUDED.observed_fingerprint
          AND channel_reconciliation_items.expected_material_fingerprint=EXCLUDED.expected_material_fingerprint
          AND channel_reconciliation_items.settled=EXCLUDED.settled
         THEN channel_reconciliation_items.run_generation ELSE EXCLUDED.run_generation END,
       classification=EXCLUDED.classification,
       observed_fingerprint=EXCLUDED.observed_fingerprint,
       expected_material_fingerprint=EXCLUDED.expected_material_fingerprint,
       repair_operation_id=EXCLUDED.repair_operation_id,
       repair_succeeded_generation=EXCLUDED.repair_succeeded_generation,settled=EXCLUDED.settled,
       updated_at=EXCLUDED.updated_at,revision=channel_reconciliation_items.revision+1,
       compared_values=EXCLUDED.compared_values
     WHERE channel_reconciliation_items.run_generation < EXCLUDED.run_generation
       AND (channel_reconciliation_items.listing_id,channel_reconciliation_items.classification,
         channel_reconciliation_items.observed_fingerprint,channel_reconciliation_items.expected_material_fingerprint,
         channel_reconciliation_items.repair_operation_id,channel_reconciliation_items.repair_succeeded_generation,
         channel_reconciliation_items.settled,channel_reconciliation_items.compared_values)
       IS DISTINCT FROM (EXCLUDED.listing_id,EXCLUDED.classification,EXCLUDED.observed_fingerprint,
         EXCLUDED.expected_material_fingerprint,EXCLUDED.repair_operation_id,EXCLUDED.repair_succeeded_generation,
         EXCLUDED.settled,EXCLUDED.compared_values)`,
    [
      connectionId,
      generation,
      updatedAt,
      JSON.stringify(
        items.map(({ listing, classification, observed, repairOperationId, repairSucceededGeneration }) => ({
          channel_listing_id: listing.channelListingId,
          listing_id: listing.listingId,
          classification,
          observed_fingerprint: observed.present ? observed.fingerprint : null,
          expected_material_fingerprint: listing.expectedMaterialFingerprint,
          repair_operation_id: repairOperationId,
          repair_succeeded_generation: repairSucceededGeneration,
          settled: classification === "in-sync" || classification === "repairable",
          compared_values:
            classification === "foreign-edit" && observed.present
              ? ({
                  observed: { ...observed.price, quantity: observed.quantity },
                  expected: { ...listing.expectedPrice, quantity: listing.expectedQuantity },
                } satisfies ComparedValues)
              : null,
        })),
      ),
    ],
  );
}

type PriorRepairState = Readonly<{
  runGeneration: number;
  classification: string;
  expectedMaterialFingerprint: string;
  repairOperationId: string | null;
  repairSucceededGeneration: number | null;
}>;

async function readPriorRepairStates(
  db: PgQueryable,
  connectionId: string,
  channelListingIds: readonly string[],
): Promise<ReadonlyMap<string, PriorRepairState>> {
  if (channelListingIds.length === 0) return new Map();
  const result = await db.query<{
    channel_listing_id: string;
    run_generation: string | number;
    classification: string;
    expected_material_fingerprint: string;
    repair_operation_id: string | null;
    repair_succeeded_generation: string | number | null;
  }>(
    `SELECT channel_listing_id,run_generation,classification,expected_material_fingerprint,
            repair_operation_id,repair_succeeded_generation
     FROM channel_reconciliation_items
     WHERE connection_id=$1 AND channel_listing_id=ANY($2::text[])`,
    [connectionId, channelListingIds],
  );
  return new Map(
    result.rows.map((row) => [
      row.channel_listing_id,
      {
        runGeneration: Number(row.run_generation),
        classification: row.classification,
        expectedMaterialFingerprint: row.expected_material_fingerprint,
        repairOperationId: row.repair_operation_id,
        repairSucceededGeneration:
          row.repair_succeeded_generation === null ? null : Number(row.repair_succeeded_generation),
      },
    ]),
  );
}

function sameRepairableBasis(
  prior: PriorRepairState | null,
  listing: ReconciliationExpectedListing,
): prior is PriorRepairState {
  return (
    prior?.classification === "repairable" &&
    prior.expectedMaterialFingerprint === listing.expectedMaterialFingerprint &&
    prior.repairSucceededGeneration === null
  );
}

function queuedOperationMatchesDesired(
  operation: OutboundOperationStatusRecord,
  listing: ReconciliationExpectedListing,
): boolean {
  return (
    operation.connectionId === listing.connectionId &&
    operation.channelListingId === listing.channelListingId &&
    operation.listingId === listing.listingId &&
    operation.operationKind === listing.desired.operationKind &&
    operation.listingRevision === listing.desired.listingRevision &&
    operation.sourceDesiredStateSequence === listing.desired.desiredStateSequence &&
    operation.sourceDesiredStateHash === listing.desired.desiredStateHash &&
    (operation.status === "pending" || operation.status === "in-flight" || operation.status === "succeeded")
  );
}

async function recordSaleLine(
  dependencies: ChannelReconciliationRuntimeDependencies,
  connection: ReconciliationConnectionSource,
  line: ChannelSaleLineV1,
  generation: number,
  backdatingAttentionAfterMs: number,
  now: string,
): Promise<Readonly<{ gap: boolean; structural: boolean }>> {
  const saleKeyFingerprint = digest(JSON.stringify(line.saleKey));
  const receipt = await dependencies.db.query(
    `SELECT 1 FROM channel_recorded_sale_receipts WHERE connection_id=$1 AND sale_key_fingerprint=$2`,
    [connection.connectionId, saleKeyFingerprint],
  );
  const locallyObservedBefore = receipt.rows.length > 0;
  const target = await resolveChannelExternalSaleTarget(dependencies.db, {
    connectionId: connection.connectionId,
    externalListingId: line.externalListingId,
    externalOfferId: line.externalOfferId,
  });
  if (target.kind === "unmappable") {
    await openGap(dependencies.db, connection.connectionId, saleKeyFingerprint, generation, now);
    await writeFinding(
      dependencies.db,
      connection.connectionId,
      `sale-${saleKeyFingerprint}`,
      generation,
      "unmappable-sale",
      null,
      saleKeyFingerprint,
      target.reason,
      now,
    );
    await leaveGapOpen(dependencies.db, connection.connectionId, saleKeyFingerprint, target.reason, generation, now);
    return { gap: true, structural: true };
  }
  const outcome = await recordMappedChannelSale(dependencies.channelSaleRecorder, {
    accountId: target.accountId,
    inventoryItemId: target.inventoryItemId,
    listingId: target.listingId,
    storageLocationId: target.storageLocationId,
    saleKey: line.saleKey,
    requestedQuantity: line.requestedQuantity,
    ...(line.unitPriceAmount !== undefined ? { unitPriceAmount: line.unitPriceAmount } : {}),
    ...(line.currencyCode !== undefined ? { currencyCode: line.currencyCode } : {}),
    ...(line.soldAt !== undefined ? { soldAt: line.soldAt } : {}),
    connectionAuditReference: connection.connectionId,
  });
  if (!("status" in outcome) || outcome.status !== "committed") {
    await openGap(dependencies.db, connection.connectionId, saleKeyFingerprint, generation, now);
    const reason = "code" in outcome ? outcome.code : "recording-refused";
    await leaveGapOpen(dependencies.db, connection.connectionId, saleKeyFingerprint, reason, generation, now);
    return { gap: true, structural: false };
  }
  const committedBeforeSweep = Date.parse(outcome.sale.committedAt) < Date.parse(now);
  if (committedBeforeSweep) {
    await rememberRecordedSale(dependencies.db, connection.connectionId, saleKeyFingerprint, now);
    if (!locallyObservedBefore) {
      await closeExistingGap(dependencies.db, connection.connectionId, saleKeyFingerprint, generation, now);
    }
    await closeFinding(dependencies.db, connection.connectionId, `sale-${saleKeyFingerprint}`, now);
    return { gap: false, structural: false };
  }
  await openGap(dependencies.db, connection.connectionId, saleKeyFingerprint, generation, now);
  await closeFinding(dependencies.db, connection.connectionId, `sale-${saleKeyFingerprint}`, now);
  await closeGap(dependencies.db, connection.connectionId, saleKeyFingerprint, generation, now);
  if (line.soldAt && Date.parse(now) - Date.parse(line.soldAt) >= backdatingAttentionAfterMs) {
    await writeFinding(
      dependencies.db,
      connection.connectionId,
      `backdated-${saleKeyFingerprint}`,
      generation,
      "backdated-sale",
      target.channelListingId,
      saleKeyFingerprint,
      "backdated-sale-recorded",
      now,
    );
  }
  return { gap: true, structural: false };
}

async function closeExistingGap(
  db: PgQueryable,
  connectionId: string,
  fingerprint: string,
  generation: number,
  now: string,
) {
  const existing = await db.query(
    `SELECT 1 FROM channel_missed_sale_gaps
     WHERE connection_id=$1 AND sale_key_fingerprint=$2 AND open=true`,
    [connectionId, fingerprint],
  );
  if (existing.rows.length > 0) await closeGap(db, connectionId, fingerprint, generation, now);
}

async function openGap(db: PgQueryable, connectionId: string, fingerprint: string, generation: number, now: string) {
  await db.query(
    `INSERT INTO channel_missed_sale_gaps
       (connection_id,sale_key_fingerprint,first_seen_generation,last_seen_generation,open,safe_reason,updated_at,revision)
     VALUES ($1,$2,$3,$3,true,NULL,$4,1) ON CONFLICT DO NOTHING`,
    [connectionId, fingerprint, generation, now],
  );
}

async function leaveGapOpen(
  db: PgQueryable,
  connectionId: string,
  fingerprint: string,
  reason: string,
  generation: number,
  now: string,
) {
  const current = await db.query<{ revision: string | number }>(
    `SELECT revision FROM channel_missed_sale_gaps WHERE connection_id=$1 AND sale_key_fingerprint=$2`,
    [connectionId, fingerprint],
  );
  await db.query(
    `UPDATE channel_missed_sale_gaps SET last_seen_generation=$3,open=true,safe_reason=$4,updated_at=$5,revision=revision+1
     WHERE connection_id=$1 AND sale_key_fingerprint=$2 AND revision=$6`,
    [connectionId, fingerprint, generation, reason.slice(0, 128), now, current.rows[0]!.revision],
  );
}

async function closeGap(db: PgQueryable, connectionId: string, fingerprint: string, generation: number, now: string) {
  const current = await db.query<{ revision: string | number }>(
    `SELECT revision FROM channel_missed_sale_gaps WHERE connection_id=$1 AND sale_key_fingerprint=$2`,
    [connectionId, fingerprint],
  );
  const updated = await db.query(
    `UPDATE channel_missed_sale_gaps SET last_seen_generation=$3,open=false,safe_reason=NULL,updated_at=$4,revision=revision+1
     WHERE connection_id=$1 AND sale_key_fingerprint=$2 AND revision=$5`,
    [connectionId, fingerprint, generation, now, current.rows[0]!.revision],
  );
  if (Number(updated.rowCount ?? 0) !== 1) throw new Error("Missed-Sale Gap close lost its revision fence.");
  await rememberRecordedSale(db, connectionId, fingerprint, now);
  await closeFinding(db, connectionId, `gap-${fingerprint}`, now);
}

async function writeFinding(
  db: PgQueryable,
  connectionId: string,
  findingId: string,
  generation: number,
  kind: "unmappable-sale" | "backdated-sale" | "unmapped-channel-state" | "persistent-sale-gap" | "stale-snapshot",
  channelListingId: string | null,
  fingerprint: string,
  safeReason: string,
  now: string,
) {
  await db.query(
    `INSERT INTO channel_reconciliation_findings
       (connection_id,finding_id,run_generation,kind,channel_listing_id,fingerprint,open,safe_reason,updated_at,revision)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,1)
     ON CONFLICT (connection_id,finding_id) DO UPDATE SET run_generation=CASE
       WHEN channel_reconciliation_findings.kind=EXCLUDED.kind
        AND channel_reconciliation_findings.channel_listing_id IS NOT DISTINCT FROM EXCLUDED.channel_listing_id
        AND channel_reconciliation_findings.fingerprint=EXCLUDED.fingerprint
        AND channel_reconciliation_findings.open
       THEN channel_reconciliation_findings.run_generation ELSE EXCLUDED.run_generation END,
       kind=EXCLUDED.kind,channel_listing_id=EXCLUDED.channel_listing_id,fingerprint=EXCLUDED.fingerprint,
       open=true,safe_reason=EXCLUDED.safe_reason,updated_at=EXCLUDED.updated_at,
       revision=channel_reconciliation_findings.revision+1
     WHERE channel_reconciliation_findings.run_generation < EXCLUDED.run_generation`,
    [connectionId, findingId, generation, kind, channelListingId, fingerprint, safeReason.slice(0, 128), now],
  );
}

async function ensurePersistentGapFinding(
  db: PgQueryable,
  connectionId: string,
  fingerprint: string,
  generation: number,
  now: string,
) {
  const existing = await db.query(
    `SELECT 1 FROM channel_reconciliation_findings
     WHERE connection_id=$1 AND fingerprint=$2 AND open=true LIMIT 1`,
    [connectionId, fingerprint],
  );
  if (existing.rows.length > 0) return;
  await writeFinding(
    db,
    connectionId,
    `gap-${fingerprint}`,
    generation,
    "persistent-sale-gap",
    null,
    fingerprint,
    "missed-sale-gap-persistent",
    now,
  );
}

async function closeTransientFindings(
  db: PgQueryable,
  connectionId: string,
  generation: number,
  completeState: boolean,
  completeSales: boolean,
  now: string,
) {
  await db.query(
    `UPDATE channel_reconciliation_findings SET open=false,updated_at=$3,revision=revision+1
     WHERE connection_id=$1 AND open=true AND run_generation < $2
       AND (($4 AND kind='unmapped-channel-state') OR ($5 AND kind='backdated-sale'))`,
    [connectionId, generation, now, completeState, completeSales],
  );
}

async function closeFinding(
  db: PgQueryable,
  connectionId: string,
  findingId: string,
  now: string,
  generation?: number,
) {
  const current = await db.query<{ revision: string | number }>(
    `SELECT revision FROM channel_reconciliation_findings
     WHERE connection_id=$1 AND finding_id=$2 AND open=true AND ($3::bigint IS NULL OR run_generation<=$3)`,
    [connectionId, findingId, generation ?? null],
  );
  if (!current.rows[0]) return;
  await db.query(
    `UPDATE channel_reconciliation_findings SET open=false,updated_at=$3,revision=revision+1
     WHERE connection_id=$1 AND finding_id=$2 AND revision=$4 AND open=true`,
    [connectionId, findingId, now, current.rows[0].revision],
  );
}

async function closeFindings(
  db: PgQueryable,
  connectionId: string,
  findingIds: readonly string[],
  now: string,
  generation: number,
) {
  if (findingIds.length === 0) return;
  await db.query(
    `UPDATE channel_reconciliation_findings SET open=false,updated_at=$3,revision=revision+1
     WHERE connection_id=$1 AND finding_id=ANY($2::text[]) AND open AND run_generation<=$4`,
    [connectionId, findingIds, now, generation],
  );
}

async function countOpenFindings(db: PgQueryable, connectionId: string): Promise<number> {
  const result = await db.query<{ count: string | number }>(
    `SELECT
       (SELECT COUNT(*) FROM channel_reconciliation_findings WHERE connection_id=$1 AND open) +
       (SELECT COUNT(*) FROM channel_missed_sale_gaps WHERE connection_id=$1 AND open) AS count`,
    [connectionId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Closes unmapped-state findings for listings Chase Sets no longer links or has applied. */
async function closeUnmanagedStateFindings(
  db: PgQueryable,
  connectionId: string,
  managedIdentities: readonly string[],
  now: string,
) {
  await db.query(
    `UPDATE channel_reconciliation_findings SET open=false,updated_at=$3,revision=revision+1
     WHERE connection_id=$1 AND open AND kind='unmapped-channel-state' AND NOT (finding_id=ANY($2::text[]))`,
    [connectionId, managedIdentities.map((identity) => `state-${digest(identity)}`), now],
  );
}

async function writeAttentionResolution(
  db: PgQueryable,
  connectionId: string,
  generation: number,
  fingerprint: string,
  resolution: "handled-on-channel" | "recovered-automatically",
  resolvedAt: string,
) {
  const inserted = await db.query(
    `INSERT INTO channel_reconciliation_attention_resolutions
       (connection_id,run_generation,fingerprint,resolution,resolved_at)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING connection_id`,
    [connectionId, generation, fingerprint, resolution, resolvedAt],
  );
  if (Number(inserted.rowCount ?? 0) === 1) return;
  const existing = await db.query<{ matches: boolean }>(
    `SELECT fingerprint=$3 AND resolution=$4 AS matches
     FROM channel_reconciliation_attention_resolutions
     WHERE connection_id=$1 AND run_generation=$2`,
    [connectionId, generation, fingerprint, resolution],
  );
  if (existing.rows[0]?.matches !== true) {
    throw new Error("Channel Reconciliation attention resolution conflicts with its open generation.");
  }
}

async function readPersistentGapFingerprints(
  db: PgQueryable,
  connectionId: string,
  generation: number,
  persistenceRuns: number,
): Promise<readonly string[]> {
  const result = await db.query<{ sale_key_fingerprint: string }>(
    `SELECT sale_key_fingerprint FROM channel_missed_sale_gaps
     WHERE connection_id=$1 AND open=true AND ($2-first_seen_generation+1) >= $3
     ORDER BY sale_key_fingerprint LIMIT 1000`,
    [connectionId, generation, persistenceRuns],
  );
  return result.rows.map((row) => row.sale_key_fingerprint);
}

async function writeHealthObservation(db: PgQueryable, observation: ChannelHealthObservationV1): Promise<void> {
  const inserted = await db.query(
    `INSERT INTO channel_reconciliation_health_observations
       (source_work_id,source_attempt,result_ordinal,payload,occurred_at)
     VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING RETURNING source_work_id`,
    [
      observation.sourceWorkId,
      observation.sourceAttempt,
      observation.resultOrdinal,
      JSON.stringify(observation),
      observation.occurredAt,
    ],
  );
  if (Number(inserted.rowCount ?? 0) === 1) return;
  const existing = await db.query<{ matches: boolean }>(
    `SELECT payload=$4::jsonb AND occurred_at=$5::timestamptz AS matches
     FROM channel_reconciliation_health_observations
     WHERE source_work_id=$1 AND source_attempt=$2 AND result_ordinal=$3`,
    [
      observation.sourceWorkId,
      observation.sourceAttempt,
      observation.resultOrdinal,
      JSON.stringify(observation),
      observation.occurredAt,
    ],
  );
  if (existing.rows[0]?.matches !== true) {
    throw new Error("Conflicting Channel Reconciliation health terminal failed closed.");
  }
}

type RunHistory = Readonly<{
  version: number;
  generation: number;
  state: "idle" | "due" | ChannelReconciliationRunResult["state"] | "running";
  runFingerprint: string | null;
  leaseExpiresAt: string | null;
  policyRevision: number;
  driftGeneration: RetainedDriftGeneration | null;
}>;

type RunSnapshotState = Omit<RunHistory, "version">;

async function loadRunHistory(
  dependencies: ChannelReconciliationRuntimeDependencies,
  { connectionId, providerKey }: Pick<ReconciliationConnectionSource, "connectionId" | "providerKey">,
): Promise<RunHistory> {
  const streamId = runStreamId(connectionId);
  const snapshot = await loadRunSnapshot(dependencies, streamId);
  const events = await readCompleteStream(dependencies.eventStore, {
    streamId,
    ...(snapshot ? { fromVersion: snapshot.version + 1 } : {}),
    maxEvents: RUN_HISTORY_TAIL_LIMIT,
  });
  let state: RunHistory["state"] = snapshot?.state ?? "idle";
  let generation = snapshot?.generation ?? 0;
  let runFingerprint: string | null = snapshot?.runFingerprint ?? null;
  let leaseExpiresAt: string | null = snapshot?.leaseExpiresAt ?? null;
  let policyRevision = snapshot?.policyRevision ?? 0;
  let driftGeneration = snapshot?.driftGeneration ?? null;
  let changedMembers: readonly DriftGenerationMember[] | null = null;
  for (const event of events) {
    if (event.eventType === "channels.channel-reconciliation.due") {
      if (state === "running" || state === "due") invalidRunHistory("a run became due while another run was active");
      const payload = closedEventPayload(event, [
        "cadencePolicyRevision",
        "connectionId",
        "dueAt",
        "generation",
        "runFingerprint",
      ]);
      const nextGeneration = positiveEventInteger(payload.generation, "generation");
      const nextPolicyRevision = nonNegativeEventInteger(payload.cadencePolicyRevision, "cadencePolicyRevision");
      const fingerprint = eventDigest(payload.runFingerprint, "runFingerprint");
      if (payload.connectionId !== connectionId || nextGeneration !== generation + 1) {
        invalidRunHistory("a due event has the wrong identity or generation");
      }
      if (fingerprint !== digest(`${connectionId}\0${nextGeneration}\0${nextPolicyRevision}`)) {
        invalidRunHistory("a due event has the wrong run fingerprint");
      }
      eventInstant(payload.dueAt, "dueAt");
      generation = nextGeneration;
      runFingerprint = fingerprint;
      leaseExpiresAt = null;
      policyRevision = nextPolicyRevision;
      state = "due";
      continue;
    }
    if (event.eventType === "channels.channel-reconciliation.started") {
      if (state !== "due" || runFingerprint === null) invalidRunHistory("a run started without becoming due");
      const payload = closedEventPayload(event, [
        "cadencePolicyRevision",
        "connectionId",
        "generation",
        "leaseExpiresAt",
        "runFingerprint",
        "startedAt",
      ]);
      const nextGeneration = positiveEventInteger(payload.generation, "generation");
      const policyRevision = nonNegativeEventInteger(payload.cadencePolicyRevision, "cadencePolicyRevision");
      const fingerprint = eventDigest(payload.runFingerprint, "runFingerprint");
      if (payload.connectionId !== connectionId || nextGeneration !== generation) {
        invalidRunHistory("a start event has the wrong identity or generation");
      }
      if (fingerprint !== digest(`${connectionId}\0${nextGeneration}\0${policyRevision}`)) {
        invalidRunHistory("a start event has the wrong run fingerprint");
      }
      eventInstant(payload.startedAt, "startedAt");
      leaseExpiresAt = eventInstant(payload.leaseExpiresAt, "leaseExpiresAt");
      if (Date.parse(leaseExpiresAt) <= Date.parse(String(payload.startedAt))) {
        invalidRunHistory("a run lease does not extend past its start");
      }
      state = "running";
      continue;
    }
    if (event.eventType === "channels.channel-reconciliation.drift-changed") {
      if (state !== "running" || runFingerprint === null) invalidRunHistory("a run changed drift without a start");
      const payload = closedEventPayload(event, ["connectionId", "generation", "members", "removed", "runFingerprint"]);
      if (
        payload.connectionId !== connectionId ||
        positiveEventInteger(payload.generation, "generation") !== generation ||
        eventDigest(payload.runFingerprint, "runFingerprint") !== runFingerprint
      ) {
        invalidRunHistory("a drift change does not match its active run");
      }
      changedMembers = applyDriftMemberChanges(changedMembers ?? driftGeneration?.members ?? [], {
        members: payload.members,
        removed: payload.removed,
      });
      continue;
    }
    if (event.eventType === "channels.channel-reconciliation.finished") {
      if (state !== "running" || runFingerprint === null) invalidRunHistory("a run finished without an active start");
      const payload = closedEventPayload(event, [
        "clean",
        "completedAt",
        "connectionId",
        "counts",
        ...("driftGeneration" in event.payload ? ["driftGeneration"] : []),
        ...("driftSummary" in event.payload ? ["driftSummary"] : []),
        "generation",
        "runFingerprint",
        "state",
      ]);
      if (
        payload.connectionId !== connectionId ||
        positiveEventInteger(payload.generation, "generation") !== generation ||
        eventDigest(payload.runFingerprint, "runFingerprint") !== runFingerprint
      ) {
        invalidRunHistory("a finish event does not match its active run");
      }
      if (payload.state !== "completed" && payload.state !== "bounded-unknown" && payload.state !== "held") {
        invalidRunHistory("a finish event has an invalid terminal state");
      }
      if (typeof payload.clean !== "boolean") invalidRunHistory("a finish event has an invalid clean flag");
      validateEventCounts(payload.counts);
      if (
        ("driftSummary" in payload && "driftGeneration" in payload) ||
        (changedMembers && !("driftSummary" in payload))
      )
        invalidRunHistory("a finish event does not say which drift it leaves");
      if ("driftGeneration" in payload || "driftSummary" in payload) {
        const next = decodeRetainedDriftGeneration(
          "driftSummary" in payload
            ? {
                ...(payload.driftSummary as Record<string, unknown>),
                members: inIdentityOrder(changedMembers ?? driftGeneration?.members ?? []),
              }
            : payload.driftGeneration,
        );
        changedMembers = null;
        if (
          (driftGeneration && !next) ||
          (next &&
            (next.generation > generation ||
              next.generation > (driftGeneration?.generation ?? 0) + 1 ||
              next.generation < (driftGeneration?.generation ?? 0)))
        )
          invalidRunHistory("invalid retained drift generation transition");
        if (next && driftGeneration?.generation === next.generation) {
          if (driftGeneration.resolution !== null && JSON.stringify(next) !== JSON.stringify(driftGeneration))
            invalidRunHistory("a resolved drift generation changed");
          const previousMembers = new Map(driftGeneration.members.map((member) => [member.identity, member]));
          const snapshotAgeRecovered =
            previousMembers.has(SNAPSHOT_AGE_MEMBER_ID) &&
            next.members.length === previousMembers.size - 1 &&
            next.members.every((member) => {
              const previous = previousMembers.get(member.identity);
              return (
                member.identity !== SNAPSHOT_AGE_MEMBER_ID &&
                previous !== undefined &&
                member.kind === previous.kind &&
                member.expectedFingerprint === previous.expectedFingerprint &&
                member.observedFingerprint === previous.observedFingerprint
              );
            });
          if (
            (next.fingerprint !== driftGeneration.fingerprint && !snapshotAgeRecovered) ||
            next.members.some((member) => {
              const previous = previousMembers.get(member.identity);
              return (
                !previous ||
                member.decisionRevision !== previous.decisionRevision ||
                (previous.recoveryRequested && !member.recoveryRequested)
              );
            })
          )
            invalidRunHistory("retained drift member identity or provenance changed");
        }
        if (
          next?.resolution &&
          next.resolution !== driftGeneration?.resolution &&
          // A TCGplayer run compares listings only, so it settles drift without ever being clean, even while held.
          (providerKey === "tcgplayer"
            ? payload.state === "bounded-unknown"
            : payload.clean !== true || payload.state !== "completed")
        )
          invalidRunHistory("drift resolved without complete clean authority");
        driftGeneration = next;
      }
      eventInstant(payload.completedAt, "completedAt");
      leaseExpiresAt = null;
      state = payload.state;
      continue;
    }
    invalidRunHistory("an unexpected event type is present");
  }
  const version = events.length > 0 ? events[events.length - 1]!.streamVersion : (snapshot?.version ?? 0);
  return { version, generation, state, runFingerprint, leaseExpiresAt, policyRevision, driftGeneration };
}

async function loadRunSnapshot(
  dependencies: ChannelReconciliationRuntimeDependencies,
  streamId: string,
): Promise<RunHistory | null> {
  try {
    const snapshot = await createPostgresAggregateSnapshotStore<unknown>({ db: dependencies.db }).loadLatest(streamId);
    if (!snapshot || snapshot.schemaVersion !== RUN_SNAPSHOT_SCHEMA_VERSION) return null;
    const state = snapshot.state;
    if (typeof state !== "object" || state === null || Array.isArray(state)) return null;
    const record = state as Record<string, unknown>;
    const expectedKeys = [
      ...("driftGeneration" in record ? ["driftGeneration"] : []),
      "generation",
      "leaseExpiresAt",
      "policyRevision",
      "runFingerprint",
      "state",
    ];
    const actualKeys = Object.keys(record).sort();
    if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
      return null;
    }
    const generation = Number(record.generation);
    if (!Number.isSafeInteger(generation) || generation < 0) return null;
    const policyRevision = Number(record.policyRevision);
    if (!Number.isSafeInteger(policyRevision) || policyRevision < 0) return null;
    const allowedStates: readonly RunHistory["state"][] = [
      "idle",
      "due",
      "running",
      "completed",
      "bounded-unknown",
      "held",
    ];
    if (!allowedStates.includes(record.state as RunHistory["state"])) return null;
    const runFingerprint = record.runFingerprint;
    if (runFingerprint !== null && (typeof runFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(runFingerprint))) {
      return null;
    }
    const leaseExpiresAt = record.leaseExpiresAt;
    if (
      leaseExpiresAt !== null &&
      (typeof leaseExpiresAt !== "string" || eventInstantOrNull(leaseExpiresAt) === null)
    ) {
      return null;
    }
    if ((record.state === "running") !== (leaseExpiresAt !== null)) return null;
    if ((generation === 0) !== (runFingerprint === null)) return null;
    if (
      generation > 0 &&
      runFingerprint !==
        digest(`${streamId.slice("channels.channel-reconciliation-".length)}\0${generation}\0${policyRevision}`)
    ) {
      return null;
    }
    return {
      version: snapshot.streamVersion,
      generation,
      state: record.state as RunHistory["state"],
      runFingerprint: runFingerprint as string | null,
      leaseExpiresAt: leaseExpiresAt as string | null,
      policyRevision,
      driftGeneration: decodeRetainedDriftGeneration(record.driftGeneration ?? null),
    };
  } catch {
    return null;
  }
}

async function saveRunSnapshot(
  dependencies: ChannelReconciliationRuntimeDependencies,
  connectionId: string,
  history: RunHistory,
): Promise<void> {
  const state: RunSnapshotState = {
    generation: history.generation,
    state: history.state,
    runFingerprint: history.runFingerprint,
    leaseExpiresAt: history.leaseExpiresAt,
    policyRevision: history.policyRevision,
    driftGeneration: history.driftGeneration,
  };
  try {
    await createPostgresAggregateSnapshotStore<RunSnapshotState>({ db: dependencies.db }).save({
      streamId: runStreamId(connectionId),
      streamVersion: history.version,
      schemaVersion: RUN_SNAPSHOT_SCHEMA_VERSION,
      state,
    });
  } catch {
    // Snapshots are a disposable load-time cache; the canonical event stream remains sufficient.
  }
}

type DecisionHistory = Readonly<{
  version: number;
  accepted: AcceptedChannelDrift | null;
  repushRequested: boolean;
  lastOperationId: string | null;
  operationFingerprints: ReadonlyMap<string, string>;
  lastRepushRevision: number;
}>;

/** The history of a listing nobody has answered a difference for. */
const UNANSWERED: DecisionHistory = {
  version: 0,
  accepted: null,
  repushRequested: false,
  lastOperationId: null,
  operationFingerprints: new Map(),
  lastRepushRevision: 0,
};

/** Reads and checks the history of every listing here that somebody answered. The others are absent. */
async function loadDecisionHistories(
  dependencies: ChannelReconciliationRuntimeDependencies,
  connectionId: string,
  channelListingIds: readonly string[],
): Promise<ReadonlyMap<string, DecisionHistory>> {
  const answered = await dependencies.db.query<{ channel_listing_id: string }>(
    `SELECT listing.id AS channel_listing_id FROM unnest($2::text[]) AS listing(id)
     WHERE EXISTS (SELECT 1 FROM channel_drift_decisions
         WHERE connection_id=$1 AND channel_listing_id=listing.id)
       OR EXISTS (SELECT 1 FROM event_store_events WHERE stream_id=$3::text||listing.id)`,
    [connectionId, channelListingIds, decisionStreamId(connectionId, "")],
  );
  const histories = new Map<string, DecisionHistory>();
  for (const { channel_listing_id: channelListingId } of answered.rows) {
    const history = await loadDecisionHistory(dependencies, connectionId, channelListingId);
    await assertDecisionProjection(dependencies.db, connectionId, channelListingId, history);
    histories.set(channelListingId, history);
  }
  return histories;
}

/** Locks these listings' decisions and refuses when any moved past the revision it was compared with. */
async function assertDecisionRevisions(
  db: PgQueryable,
  connectionId: string,
  revisions: ReadonlyMap<string, number>,
): Promise<void> {
  const result = await db.query<{ channel_listing_id: string; revision: string | number }>(
    `SELECT channel_listing_id,revision FROM channel_drift_decisions
     WHERE connection_id=$1 AND channel_listing_id=ANY($2::text[]) ORDER BY channel_listing_id FOR UPDATE`,
    [connectionId, [...revisions.keys()]],
  );
  const current = new Map(result.rows.map((row) => [row.channel_listing_id, Number(row.revision)]));
  for (const [channelListingId, revision] of revisions)
    if ((current.get(channelListingId) ?? 0) !== revision)
      throw new Error("Channel Drift Decision projection does not match its event history.");
}

async function loadDecisionHistory(
  dependencies: ChannelReconciliationRuntimeDependencies,
  connectionId: string,
  channelListingId: string,
): Promise<DecisionHistory> {
  const events = await readCompleteStream(dependencies.eventStore, {
    streamId: decisionStreamId(connectionId, channelListingId),
    maxEvents: 10_000,
  });
  let accepted: AcceptedChannelDrift | null = null;
  let repushRequested = false;
  let lastOperationId: string | null = null;
  const operationFingerprints = new Map<string, string>();
  let lastRepushRevision = 0;
  for (const event of events) {
    if (event.eventType === "channels.channel-drift.accepted") {
      const payload = closedEventPayload(event, [
        "acceptedAtRunGeneration",
        "channelListingId",
        "connectionId",
        "expectedDecisionRevision",
        "expectedMaterialFingerprint",
        "observedFingerprint",
        "operationId",
      ]);
      validateDecisionEventBase(payload, event, connectionId, channelListingId);
      const operationId = eventText(payload.operationId, "operationId");
      if (operationFingerprints.has(operationId)) invalidDecisionHistory("a command operation is repeated");
      operationFingerprints.set(operationId, decisionInputFingerprint("accept", payload));
      accepted = {
        observedFingerprint: eventDigest(payload.observedFingerprint, "observedFingerprint"),
        expectedMaterialFingerprint: eventDigest(payload.expectedMaterialFingerprint, "expectedMaterialFingerprint"),
        acceptedAtRunGeneration: positiveEventInteger(payload.acceptedAtRunGeneration, "acceptedAtRunGeneration"),
      };
      repushRequested = false;
      lastOperationId = operationId;
      continue;
    }
    if (event.eventType === "channels.channel-drift.repush-requested") {
      lastRepushRevision = event.streamVersion;
      const payload = closedEventPayload(event, [
        "channelListingId",
        "connectionId",
        "expectedDecisionRevision",
        "operationId",
      ]);
      validateDecisionEventBase(payload, event, connectionId, channelListingId);
      const operationId = eventText(payload.operationId, "operationId");
      if (operationFingerprints.has(operationId)) invalidDecisionHistory("a command operation is repeated");
      operationFingerprints.set(operationId, decisionInputFingerprint("repush", payload));
      accepted = null;
      repushRequested = true;
      lastOperationId = operationId;
      continue;
    }
    if (event.eventType === "channels.channel-drift.repush-enqueued") {
      const payload = closedEventPayload(event, [
        "channelListingId",
        "connectionId",
        "expectedDecisionRevision",
        "operationId",
      ]);
      validateDecisionEventBase(payload, event, connectionId, channelListingId);
      const operationId = eventText(payload.operationId, "operationId");
      if (!repushRequested || lastOperationId !== operationId || !operationFingerprints.has(operationId)) {
        invalidDecisionHistory("a repush completion does not match an active request");
      }
      repushRequested = false;
      continue;
    }
    invalidDecisionHistory("an unexpected event type is present");
  }
  return {
    version: events.length,
    accepted,
    repushRequested,
    lastOperationId,
    operationFingerprints,
    lastRepushRevision,
  };
}

function decisionInputFingerprint(kind: "accept" | "repush", input: Readonly<Record<string, unknown>>): string {
  return digest(
    JSON.stringify([
      kind,
      input.connectionId,
      input.channelListingId,
      input.expectedDecisionRevision,
      input.operationId,
      input.observedFingerprint ?? null,
      input.expectedMaterialFingerprint ?? null,
    ]),
  );
}

async function assertDecisionProjection(
  db: PgQueryable,
  connectionId: string,
  channelListingId: string,
  history: DecisionHistory,
): Promise<void> {
  const result = await db.query<{
    revision: string | number;
    accepted_observed_fingerprint: string | null;
    accepted_expected_material_fingerprint: string | null;
    accepted_at_run_generation: string | number | null;
    repush_requested: boolean;
    last_operation_id: string | null;
  }>(
    `SELECT revision,accepted_observed_fingerprint,accepted_expected_material_fingerprint,
            accepted_at_run_generation,repush_requested,last_operation_id
     FROM channel_drift_decisions WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE`,
    [connectionId, channelListingId],
  );
  const row = result.rows[0];
  if (!row && history.version === 0) return;
  if (
    !row ||
    Number(row.revision) !== history.version ||
    row.accepted_observed_fingerprint !== (history.accepted?.observedFingerprint ?? null) ||
    row.accepted_expected_material_fingerprint !== (history.accepted?.expectedMaterialFingerprint ?? null) ||
    (row.accepted_at_run_generation === null ? null : Number(row.accepted_at_run_generation)) !==
      (history.accepted?.acceptedAtRunGeneration ?? null) ||
    row.repush_requested !== history.repushRequested ||
    row.last_operation_id !== history.lastOperationId
  ) {
    throw new Error("Channel Drift Decision projection does not match its event history.");
  }
}

function validateDecisionEventBase(
  payload: Record<string, unknown>,
  event: StoredEvent,
  connectionId: string,
  channelListingId: string,
) {
  if (payload.connectionId !== connectionId || payload.channelListingId !== channelListingId) {
    invalidDecisionHistory("an event has the wrong identity");
  }
  if (
    nonNegativeEventInteger(payload.expectedDecisionRevision, "expectedDecisionRevision") !==
    event.streamVersion - 1
  ) {
    invalidDecisionHistory("an event has the wrong expected revision");
  }
}

function closedEventPayload(event: StoredEvent, expectedKeys: readonly string[]): Record<string, unknown> {
  const payload = event.payload as Record<string, unknown>;
  const actualKeys = Object.keys(payload).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new Error(`Invalid ${event.eventType} event history: payload is not recursively closed.`);
  }
  return payload;
}

function validateEventCounts(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalidRunHistory("counts are invalid");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(zeroCounts()).sort();
  const actual = Object.keys(record).sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    invalidRunHistory("counts are not recursively closed");
  }
  for (const key of keys) nonNegativeEventInteger(record[key], `counts.${key}`);
}

function eventText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || [...value].length > 512) {
    invalidDecisionHistory(`${label} is invalid`);
  }
  return value;
}

function eventDigest(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`Invalid reconciliation event history: ${label} is invalid.`);
  }
  return value;
}

function positiveEventInteger(value: unknown, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error(`Invalid reconciliation event history: ${label} is invalid.`);
  return number;
}

function nonNegativeEventInteger(value: unknown, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw new Error(`Invalid reconciliation event history: ${label} is invalid.`);
  return number;
}

function eventInstant(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error(`Invalid reconciliation event history: ${label} is invalid.`);
  }
  return value;
}

function eventInstantOrNull(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ? value : null;
}

function databaseInstant(value: Date | string | null): string | null {
  return value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function runStreamId(connectionId: string): string {
  return `channels.channel-reconciliation-${connectionId}`;
}

function decisionStreamId(connectionId: string, channelListingId: string): string {
  return `channels.channel-drift-decision-${connectionId}-${channelListingId}`;
}

function invalidRunHistory(reason: string): never {
  throw new Error(`Invalid Channel Reconciliation Run event history: ${reason}.`);
}

function invalidDecisionHistory(reason: string): never {
  throw new Error(`Invalid Channel Drift Decision event history: ${reason}.`);
}

async function enqueueDecisionRepush(
  dependencies: ChannelReconciliationRuntimeDependencies,
  db: PgQueryable,
  decision: ChannelDriftDecision,
  context: EventStoreContext,
  now: string,
): Promise<boolean> {
  if (!decision.operationId) throw new Error("Channel Drift repush request has no operation identity.");
  const expected = await readExpectedReconciliationListings(db, {
    connectionId: decision.connectionId,
    channelListingId: decision.channelListingId,
    limit: 1,
  });
  const listing = expected.items[0];
  if (!listing) throw new Error("Channel Drift repush has no current desired-state provenance.");
  const input = { ...listing.desired, repushOperationId: decision.operationId };
  const operation = await dependencies.outboundSync.enqueueRepush(input, db);
  if (
    !operation ||
    operation.operationId !== deriveOutboundRepushOperationId(input) ||
    !queuedOperationMatchesDesired(operation, listing) ||
    operation.payloadDigest !== payloadDigest(input.payload) ||
    operation.sourceEventId !== input.envelope.sourceEventId ||
    operation.sourceStreamId !== input.envelope.sourceStreamId ||
    operation.sourceStreamVersion !== input.envelope.sourceStreamVersion ||
    operation.sourceGlobalPosition !== input.envelope.sourceGlobalPosition ||
    operation.sourceOccurredAt !== input.envelope.sourceOccurredAt
  )
    return false;
  const result = await db.query(
    `UPDATE channel_drift_decisions SET revision=revision+1,repush_requested=false,updated_at=$4
       WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3 AND repush_requested=true AND last_operation_id=$5`,
    [decision.connectionId, decision.channelListingId, decision.revision, now, decision.operationId],
  );
  if (Number(result.rowCount ?? 0) !== 1) throw new Error("Channel Drift repush request lost its revision fence.");
  await dependencies.eventStore.appendToStreamInTransaction(db, {
    streamId: decisionStreamId(decision.connectionId, decision.channelListingId),
    expectedVersion: decision.revision,
    context,
    wakeSourceContextName: "channels",
    events: [
      {
        eventType: "channels.channel-drift.repush-enqueued",
        payload: {
          connectionId: decision.connectionId,
          channelListingId: decision.channelListingId,
          operationId: decision.operationId,
          expectedDecisionRevision: decision.revision,
        },
      },
    ],
  });
  return true;
}

function incrementClassification(counts: MutableCounts, classification: ReturnType<typeof classifyChannelDrift>) {
  switch (classification) {
    case "in-sync":
      counts.inSync += 1;
      return;
    case "repairable":
      counts.repairable += 1;
      return;
    case "foreign-edit":
      counts.foreignEdit += 1;
      return;
    case "structural":
      counts.structural += 1;
      return;
    case "source-unavailable":
      counts.sourceUnavailable += 1;
      return;
  }
}

function assertDecisionInput(input: AcceptChannelDrift | RepushChannelListing, kind: "accept" | "repush") {
  const expectedKeys =
    kind === "accept"
      ? [
          "channelListingId",
          "connectionId",
          "expectedDecisionRevision",
          "expectedMaterialFingerprint",
          "observedFingerprint",
          "operationId",
        ]
      : ["channelListingId", "connectionId", "expectedDecisionRevision", "operationId"];
  const actualKeys = Object.keys(input).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new ChannelDriftError("invalid-command");
  }
  for (const key of ["connectionId", "channelListingId", "operationId"] as const) {
    if (typeof input[key] !== "string" || input[key].length < 1 || [...input[key]].length > 512) {
      throw new ChannelDriftError("invalid-command");
    }
  }
  if (!Number.isSafeInteger(input.expectedDecisionRevision) || input.expectedDecisionRevision < 0) {
    throw new ChannelDriftError("invalid-command");
  }
  if (kind === "accept") {
    const accept = input as AcceptChannelDrift;
    if (
      !/^[a-f0-9]{64}$/.test(accept.observedFingerprint) ||
      !/^[a-f0-9]{64}$/.test(accept.expectedMaterialFingerprint)
    ) {
      throw new ChannelDriftError("invalid-command");
    }
  }
}

function assertAccountContext(connection: ReconciliationConnectionSource, context: EventStoreContext) {
  if (String(context.audit.forAccountId) !== connection.accountId) {
    throw new Error("Channel Reconciliation context must be scoped to the connection account.");
  }
}

async function safeKillSwitch(
  resolve: ChannelReconciliationRuntimeDependencies["resolveKillSwitch"],
): Promise<ChannelOutboundKillSwitchPolicyValue | null> {
  try {
    return await resolve();
  } catch {
    return null;
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertPositive(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive safe integer.`);
}
