import { signInReleaseBefore, type SellerSignInObservation } from "../domain/seller-sign-in-observation";
import type { PgQueryable, PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { ResolvedPolicy } from "@chase-sets/platform-policy/resolver";
import type { ChannelProviderRegistry } from "../../publication-port/domain/contracts";
import { readStagedHolds, retryAfterConnectorRecovery } from "../../outbound-sync/api/staged-holds";
import {
  connectorJournalMemberLimit,
  OutboundSyncError,
  type OutboundSyncServices,
} from "../../outbound-sync/domain/contracts";
import type { TcgplayerCsvServices } from "../../tcgplayer-csv/api/runtime";
import { ChannelSyncRunError } from "../../tcgplayer-csv/domain/contracts";
import { ConnectorPairingError, type ConnectorIdentity } from "../domain/contracts";
import type { ConnectorPolicy } from "../domain/policy";
import { decodeServedConnectorPolicy, deriveServedPolicyIdentity } from "../domain/served-policy-identity";
import { recordConnectorHeartbeat } from "../read-model/liveness";
import { changeDispatchWindow } from "../read-model/dispatch-window";
import {
  assertConnectorClaim,
  assertConnectorInbound,
  assertConnectorReport,
  ConnectorTransportError,
  isConnectorStagedRunBinding,
} from "../domain/transport";
import { readConnectorPairingContext } from "../read-model/pairing-context";
import { admitConnectorInbound, createConnectorInboundReader } from "../read-model/inbound";
import type { ConnectorFeedServices } from "./runtime";
import { admitReadyToShipCanaryMember } from "../../outbound-sync/api/ready-to-ship-canary";
import { canaryPageClaim, isCanarySalePullId } from "../../outbound-sync/domain/ready-to-ship-canary";
import { assertTcgplayerOrderRecord } from "../../tcgplayer-orders/domain/contracts";
import {
  assertSellerMarketEvidenceSubmission,
  isSellerMarketEvidenceSubmission,
  sellerMarketEvidenceEventContext,
} from "../domain/seller-market-evidence";
import { admitSellerMarketEvidence, claimSellerMarketEvidence } from "../read-model/seller-market-evidence";
import { assertHistoryResult } from "../../tcgplayer-orders/domain/history";
import { claimHistory, settleHistory } from "../../tcgplayer-orders/read-model/history";
import { assertClosedRecord } from "../../connections/domain/validation";

type RequestAuthority = Readonly<{ token: string; connectionId: string }>;
type Identify = (identity: ConnectorIdentity) => void;
export function createConnectorTransport(
  deps: Readonly<{
    db: PgTransactionalPool;
    authority: ConnectorFeedServices;
    outboundSync: OutboundSyncServices;
    registry: ChannelProviderRegistry;
    readyToShipCanaryOwnerUserId?: string;
    stagedRuns?: Pick<TcgplayerCsvServices, "bindConnectorReadbackRun">;
    resolvePolicy: () => Promise<ResolvedPolicy<ConnectorPolicy>>;
    /** Publishes admitted seller market evidence. Without it that admission is unavailable. */
    eventStore?: PostgresEventStore;
    now?: () => Date;
  }>,
) {
  const now = deps.now ?? (() => new Date());
  async function snapshot(): Promise<ResolvedPolicy<ConnectorPolicy>> {
    try {
      return decodeServedConnectorPolicy(await deps.resolvePolicy());
    } catch {
      throw new ConnectorTransportError("policy-unavailable");
    }
  }
  async function policy(): Promise<ConnectorPolicy> {
    return (await snapshot()).value;
  }
  return {
    resolveTransportPolicy: policy,
    readAdmittedConnectorInboundEvents: createConnectorInboundReader(deps.db),
    async claim(
      input: RequestAuthority,
      value: unknown,
      identify: Identify,
      dispatchWindows = false,
      signIn: SellerSignInObservation | null = null,
    ) {
      assertConnectorClaim(value);
      const admittedPolicy = await snapshot();
      const resolved = admittedPolicy.value;
      const window = value.providerWindow;
      if (window) {
        const granted = await deps.authority.withAuthority(
          { ...input, operation: "claim" },
          async (authority, db) => {
            if (!authority.pairingId || !authority.grant || authority.connectionState !== "active")
              throw new ConnectorPairingError("authorization-refused");
            const at = now();
            const granted = await changeDispatchWindow(db, input.connectionId, authority.pairingId, window, at);
            if (!granted && window.phase === "begin")
              await recordConnectorHeartbeat(db, {
                connectionId: input.connectionId,
                pairingId: authority.pairingId,
                at: at.toISOString(),
                pollWindowSeconds: resolved.pollWindowSeconds,
                policyIdentity: deriveServedPolicyIdentity(admittedPolicy),
              });
            return granted;
          },
          identify,
        );
        return {
          reservation: null,
          pollWindowSeconds: resolved.pollWindowSeconds,
          providerWindow: granted ? window.nonce : undefined,
          requiredLeaseMs: undefined,
        };
      }
      const policyIdentity = deriveServedPolicyIdentity(admittedPolicy);
      const admission = await deps.authority.withAuthority(
        { ...input, operation: "claim" },
        async (authority, db: PgQueryable, accessExpiresAtMs) => {
          if (!authority.pairingId || !authority.grant) throw new ConnectorPairingError("invalid-credential");
          const at = now().toISOString();
          if (signIn?.state === "signed-in" && dispatchWindows && authority.connectionState === "active") {
            // Seller-local evidence, not proof of sign-in: it only releases retry timing for sign-in holds,
            // never dispatch pacing, and at most once per five minutes. The connector resends its latest
            // observation on every work claim, so this is idempotent: only a hold reported before the
            // observation's server-issued time is released, and nothing observed before this pairing counts.
            // Both comparisons keep a fixed clock allowance, since the stamps come from different pods.
            const observedAt = signInReleaseBefore(signIn, at);
            const admitted = await db.query(
              `UPDATE channel_connector_pairings SET inventory_recovery_after=$3::timestamptz + interval '5 minutes'
               WHERE connection_id=$1 AND pairing_id=$2 AND state='paired' AND created_at < $4::timestamptz
                 AND (inventory_recovery_after IS NULL OR inventory_recovery_after <= $3)
               RETURNING pairing_id`,
              [input.connectionId, authority.pairingId, at, observedAt],
            );
            if (admitted.rows.length)
              await retryAfterConnectorRecovery(db, input.connectionId, at, "signed-in", observedAt);
          }
          await recordConnectorHeartbeat(db, {
            connectionId: input.connectionId,
            pairingId: authority.pairingId,
            at,
            pollWindowSeconds: resolved.pollWindowSeconds,
            policyIdentity,
          });
          return {
            accountId: authority.accountId,
            accessExpiresAtMs,
            paused: authority.connectionState === "paused",
            active: authority.connectionState === "active",
            pairingId: authority.pairingId,
            canaryGrantId:
              value.readyToShipCanary && authority.grant.userId === deps.readyToShipCanaryOwnerUserId
                ? authority.grant.grantId
                : undefined,
          };
        },
        identify,
      );
      // The committed authority transaction must release the connection stream before the canonical health hold reads it.
      // Only the server knows the active lease. Do not reserve work beyond the presented token's lifetime.
      const maxLeaseExpiresAtMs = admission.accessExpiresAtMs - 30_000;
      const insufficient = () => maxLeaseExpiresAtMs <= now().getTime() + resolved.leaseMs;
      const reservation =
        !dispatchWindows || admission.paused || value.maxOperations === 0 || insufficient()
          ? null
          : await deps.outboundSync.reserveConnectorClaimedOperations({
              connectionId: input.connectionId,
              claimant: { claimantKind: "connector", claimantId: admission.pairingId },
              registry: deps.registry,
              maxOperations: Math.min(
                value.maxOperations ?? connectorJournalMemberLimit,
                connectorJournalMemberLimit,
                resolved.maxOperationsPerClaim,
              ),
              leaseMs: resolved.leaseMs,
              maxLeaseExpiresAtMs,
              capabilities: value.capabilities ?? [],
              ...(admission.canaryGrantId ? { canaryGrantId: admission.canaryGrantId } : {}),
            });
      // Lets a connector confirm, between provider reads, that the server still authorizes them.
      const connectionState = admission.active ? ("active" as const) : ("inactive" as const);
      if (!reservation && !admission.paused && insufficient())
        return {
          reservation: null,
          pollWindowSeconds: resolved.pollWindowSeconds,
          requiredLeaseMs: resolved.leaseMs,
          connectionState,
        };
      const permission = value.history;
      const history =
        !reservation &&
        dispatchWindows &&
        !admission.paused &&
        permission &&
        value.maxOperations !== 0 &&
        value.capabilities?.length
          ? await deps.authority.withAuthority(
              { ...input, operation: "claim" },
              async (authority, db) => {
                if (
                  !authority.pairingId ||
                  !authority.grant ||
                  !authority.claimReportAllowed ||
                  authority.connectionState !== "active" ||
                  authority.pairingId !== admission.pairingId
                )
                  throw new ConnectorPairingError("authorization-refused");
                const connection = await db.query(
                  "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer' AND status='active'",
                  [authority.connectionId, authority.accountId],
                );
                if (!connection.rows.length) return null;
                const work = await claimHistory(
                  db,
                  { ...authority, pairingId: authority.pairingId },
                  permission,
                  now(),
                );
                return permission === "required" ? ("permission" as const) : work;
              },
              identify,
            )
          : null;
      // One TCGplayer read per claim: market evidence waits while order history has work.
      const marketAccess = value.marketEvidence;
      const marketEvidence =
        deps.eventStore &&
        !reservation &&
        dispatchWindows &&
        !admission.paused &&
        marketAccess &&
        (history === null || history === "permission") &&
        value.maxOperations !== 0 &&
        value.capabilities?.length
          ? await deps.authority.withAuthority(
              { ...input, operation: "claim" },
              async (authority, db) => {
                if (
                  !authority.pairingId ||
                  !authority.grant ||
                  !authority.claimReportAllowed ||
                  authority.connectionState !== "active" ||
                  authority.pairingId !== admission.pairingId
                )
                  throw new ConnectorPairingError("authorization-refused");
                const connection = await db.query(
                  "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer' AND status='active'",
                  [authority.connectionId, authority.accountId],
                );
                if (!connection.rows.length) return null;
                return claimSellerMarketEvidence(
                  db,
                  {
                    connectionId: authority.connectionId,
                    accountId: authority.accountId,
                    pairingId: authority.pairingId,
                    grantId: authority.grant.grantId,
                  },
                  marketAccess,
                  now(),
                );
              },
              identify,
            )
          : null;
      if (!reservation && value.capabilities?.some((kind) => ["publish", "update", "delist"].includes(kind))) {
        const [hold] = await readStagedHolds(deps.db, {
          accountId: admission.accountId,
          connectionId: input.connectionId,
        });
        return {
          reservation: null,
          pollWindowSeconds: resolved.pollWindowSeconds,
          inventoryHold: hold ? `${hold.reason}:${hold.listings}` : "none",
          history,
          marketEvidence,
          connectionState,
        };
      }
      return {
        reservation,
        pollWindowSeconds: resolved.pollWindowSeconds,
        ...(history ? { history } : {}),
        ...(marketEvidence ? { marketEvidence } : {}),
        connectionState,
      };
    },
    async report(input: RequestAuthority, value: unknown, identify: Identify) {
      await policy();
      if (isConnectorStagedRunBinding(value)) {
        // Binding a connector-composed Staged run precedes any write, under the same report scope:
        // a new scope would strand every existing pairing. Issue: https://github.com/chase-sets/chase-sets/issues/12623
        const stagedRuns = deps.stagedRuns;
        if (!stagedRuns) throw new OutboundSyncError("run-settlement-unavailable");
        await deps.authority.withAuthority(
          { ...input, operation: "report" },
          async (authority, db) => {
            if (!authority.pairingId) throw new ConnectorPairingError("invalid-credential");
            const context = await readConnectorPairingContext(db, authority.connectionId, authority.pairingId);
            try {
              await stagedRuns.bindConnectorReadbackRun(
                db,
                {
                  connectionId: authority.connectionId,
                  reservationId: value.reservationId,
                  claimant: { claimantKind: "connector", claimantId: authority.pairingId },
                  binding: value.stagedRun,
                  boundAt: now().toISOString(),
                },
                context,
              );
            } catch (error) {
              if (!(error instanceof ChannelSyncRunError)) throw error;
              throw new OutboundSyncError(error.code === "invalid-input" ? "invalid-input" : "stale-fence");
            }
          },
          identify,
        );
        return;
      }
      assertConnectorReport(value);
      await deps.authority.withAuthority(
        { ...input, operation: "report" },
        async (authority, db) => {
          if (!authority.pairingId) throw new ConnectorPairingError("invalid-credential");
          // Settle on the authority transaction: its connection lock fences the settlement, and a second
          // checkout would wait on Channels' size-1 pool.
          await deps.outboundSync.reportClaimedOperationOutcomes(
            {
              reservationId: value.reservationId,
              outcomes: value.outcomes,
              ...(value.runSettlement ? { runSettlement: { ...value.runSettlement, context: null } } : {}),
              claimant: { claimantKind: "connector", claimantId: authority.pairingId },
            },
            db,
          );
        },
        identify,
      );
    },
    async ingest(input: RequestAuthority, value: unknown, identify: Identify) {
      const resolved = await policy();
      if (isSellerMarketEvidenceSubmission(value)) {
        assertSellerMarketEvidenceSubmission(value, resolved.maxIngestBytes);
        const eventStore = deps.eventStore;
        if (!eventStore) throw new ConnectorPairingError("unavailable");
        const admission = await deps.authority.withAuthority(
          { ...input, operation: "ingest" },
          async (authority, db) => {
            if (
              !authority.pairingId ||
              !authority.grant ||
              !authority.claimReportAllowed ||
              authority.connectionState !== "active"
            )
              throw new ConnectorPairingError("authorization-refused");
            const grant = authority.grant;
            return admitSellerMarketEvidence(
              db,
              {
                connectionId: input.connectionId,
                accountId: authority.accountId,
                pairingId: authority.pairingId,
                grantId: grant.grantId,
              },
              value,
              now(),
              async (payload) => {
                await eventStore.appendToStreamInTransaction(db, {
                  streamId: `channels.seller-market-evidence-${payload.requestId}`,
                  expectedVersion: "no_stream",
                  wakeSourceContextName: "channels",
                  context: sellerMarketEvidenceEventContext,
                  events: [{ eventType: "channels.seller-market-evidence.admitted", payload }],
                });
              },
            );
          },
          identify,
        );
        // The mismatch commits first, so the seller's status shows why sync stopped.
        if (admission === "seller-mismatch") throw new ConnectorPairingError("authorization-refused");
        return;
      }
      if (value && typeof value === "object" && "inboundKind" in value && value.inboundKind === "order-history/v1") {
        assertClosedRecord(value, ["inboundKind", "lease", "result"], "history admission");
        const { lease, result }: Record<string, unknown> = value;
        if (
          typeof lease !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(lease)
        )
          throw new ConnectorPairingError("invalid-request");
        try {
          assertHistoryResult(result);
        } catch {
          throw new ConnectorPairingError("invalid-request");
        }
        if (
          (result.kind === "page"
            ? result.references.length
            : result.kind === "detail"
              ? result.order.lines.length
              : 0) > resolved.maxIngestRecords
        )
          throw new ConnectorPairingError("invalid-request");
        return deps.authority.withAuthority(
          { ...input, operation: "ingest" },
          async (authority, db) => {
            if (
              !authority.pairingId ||
              !authority.grant ||
              !authority.claimReportAllowed ||
              authority.connectionState !== "active"
            )
              throw new ConnectorPairingError("authorization-refused");
            await settleHistory(db, { ...authority, pairingId: authority.pairingId }, lease, result, now());
          },
          identify,
        );
      }
      assertConnectorInbound(value, resolved);
      await deps.authority.withAuthority(
        { ...input, operation: "ingest" },
        async (authority, db) => {
          if (value.canaryReservationId) {
            if (
              authority.connectionState !== "active" ||
              !authority.claimReportAllowed ||
              !authority.pairingId ||
              !authority.grant ||
              authority.grant.userId !== deps.readyToShipCanaryOwnerUserId ||
              value.inboundKind !== "order" ||
              value.payload.records.length !== 1
            )
              throw new ConnectorPairingError("authorization-refused");
            const sale = value.payload.records[0];
            try {
              assertTcgplayerOrderRecord(sale);
            } catch {
              throw new ConnectorPairingError("invalid-request");
            }
            const pageClaim = canaryPageClaim(sale.pullId);
            if (!pageClaim || sale.kind !== "order") throw new ConnectorPairingError("authorization-refused");
            const { receivedAt, expiresAt } = await admitReadyToShipCanaryMember(
              db,
              {
                connectionId: input.connectionId,
                pairingId: authority.pairingId,
                grantId: authority.grant.grantId,
              },
              value.canaryReservationId,
              pageClaim,
              sale,
              value,
              now,
            );
            await admitConnectorInbound(db, input.connectionId, value, receivedAt);
            // The inbox lock can outlast the lease. Both writes roll back together.
            if (now().toISOString() >= expiresAt) throw new ConnectorPairingError("authorization-refused");
            return;
          }
          if (
            value.inboundKind === "order" &&
            value.payload.records.some((record) => isCanarySalePullId(record.pullId))
          )
            throw new ConnectorPairingError("authorization-refused");
          await admitConnectorInbound(db, input.connectionId, value, now().toISOString());
        },
        identify,
      );
    },
  };
}
export type ConnectorTransportServices = ReturnType<typeof createConnectorTransport>;
