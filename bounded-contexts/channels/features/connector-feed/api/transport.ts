import { signInReleaseBefore, type SellerSignInObservation } from "../domain/seller-sign-in-observation";
import type { PgQueryable, PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { ResolvedPolicy } from "@chase-sets/platform-policy/resolver";
import type { ChannelProviderRegistry } from "../../publication-port/domain/contracts";
import { refuseHeldRaises, runRaisesHeldQuantity } from "../../outbound-sync/api/held-raises";
import { readStagedHolds, retryAfterConnectorRecovery } from "../../outbound-sync/api/staged-holds";
import { decodeConnectorReadbackRunBinding } from "../../tcgplayer-csv/domain/connector-readback-run";
import {
  connectorJournalMemberLimit,
  OutboundSyncError,
  type ConnectorClaimCapability,
  type OutboundSyncServices,
} from "../../outbound-sync/domain/contracts";
import type { TcgplayerCsvServices } from "../../tcgplayer-csv/api/runtime";
import { ChannelSyncRunError } from "../../tcgplayer-csv/domain/contracts";
import { ConnectorPairingError, type ConnectorAuthority, type ConnectorIdentity } from "../domain/contracts";
import type { ConnectorPolicy } from "../domain/policy";
import { decodeServedConnectorPolicy, deriveServedPolicyIdentity } from "../domain/served-policy-identity";
import { recordConnectorHeartbeat } from "../read-model/liveness";
import { changeDispatchWindow, earlierPairingHoldsWindow, historyReadLast } from "../read-model/dispatch-window";
import {
  assertConnectorClaim,
  assertConnectorInbound,
  assertConnectorReport,
  ConnectorTransportError,
  isConnectorLiveMoveAdmission,
  isConnectorStagedRunBinding,
} from "../domain/transport";
import { readConnectorPairingContext } from "../read-model/pairing-context";
import { admitConnectorInbound, createConnectorInboundReader } from "../read-model/inbound";
import type { ConnectorFeedServices } from "./runtime";
import { isCanarySalePullId } from "../../outbound-sync/domain/ready-to-ship-canary";
import {
  assertSellerMarketEvidenceSubmission,
  isSellerMarketEvidenceSubmission,
  sellerMarketEvidenceEventContext,
} from "../domain/seller-market-evidence";
import {
  admitSellerMarketEvidence,
  claimSellerMarketEvidence,
  readMarketPace,
} from "../read-model/seller-market-evidence";
import { readMarketCoverage } from "../read-model/market-coverage";
import { readMatchedSkus, type MatchedSku } from "../read-model/matched-skus";
import { assertHistoryResult } from "../../tcgplayer-orders/domain/history";
import { marketTurnDue } from "../read-model/market-turn";
import { claimHistory, settleHistory } from "../../tcgplayer-orders/read-model/history";
import { newOrderReadDue, salesReadBeforeChanges } from "../../tcgplayer-orders/read-model/sales-before-changes";
import { readTcgplayerSellerBinding } from "../../tcgplayer-orders/read-model/seller-binding";
import { assertClosedRecord } from "../../connections/domain/validation";
import {
  parseSkuReadAdmission,
  skuReadLeaseSeconds,
  skuReadsPerClaim,
  type ChannelSkuReadPort,
  type SkuReadAdmission,
  type SkuReadClaim,
} from "../domain/sku-reads";
import { consumeSkuReadClaims, issueSkuReadClaims, skuReadWindowClosed } from "../read-model/sku-read-claims";

type RequestAuthority = Readonly<{ token: string; connectionId: string }>;
type Identify = (identity: ConnectorIdentity) => void;
export function createConnectorTransport(
  deps: Readonly<{
    db: PgTransactionalPool;
    authority: ConnectorFeedServices;
    outboundSync: OutboundSyncServices;
    registry: ChannelProviderRegistry;
    stagedRuns?: Pick<TcgplayerCsvServices, "bindConnectorReadbackRun" | "admitConnectorReadbackMove">;
    resolvePolicy: () => Promise<ResolvedPolicy<ConnectorPolicy>>;
    /** Inventory's channel SKU links; absent, the connector is never asked to read SKUs or prices for them. */
    skuReads?: ChannelSkuReadPort;
    /** Publishes admitted seller market evidence. Without it that admission is unavailable. */
    eventStore?: PostgresEventStore;
    now?: () => Date;
  }>,
) {
  const now = deps.now ?? (() => new Date());
  /** The authority SKU reads need: a live pairing of an active connection, by a current member. */
  function skuReadAuthority(authority: ConnectorAuthority, pairingId: string | null) {
    if (
      !authority.pairingId ||
      !authority.grant ||
      !authority.claimReportAllowed ||
      authority.connectionState !== "active" ||
      (pairingId !== null && authority.pairingId !== pairingId)
    )
      return null;
    return { pairingId: authority.pairingId, grantId: authority.grant.grantId };
  }
  async function pairingGrantsSkuReads(db: PgQueryable, connectionId: string, pairingId: string) {
    const pairing = await db.query<{ sku_reads_granted: boolean }>(
      "SELECT sku_reads_granted FROM channel_connector_pairings WHERE connection_id=$1 AND pairing_id=$2",
      [connectionId, pairingId],
    );
    return pairing.rows[0]?.sku_reads_granted === true;
  }
  async function activeTcgplayerConnection(db: PgQueryable, authority: ConnectorAuthority) {
    const connection = await db.query(
      "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer' AND status='active'",
      [authority.connectionId, authority.accountId],
    );
    return connection.rows.length > 0;
  }
  /**
   * Records whether this connector can read SKUs, then hands it one product's due SKUs (or asks for
   * access). Access is asked for while SKUs wait to be read, and also when the seller's exports
   * have opened no links yet, so a connector that can read only orders is offered the upgrade.
   * Work is handed out only while the connection's provider dispatch window is free, and is bound
   * to the pairing and grant that asked for it. Inventory is called only between the authority
   * transactions, and an Inventory failure costs only this claim's SKU reads, never the claim.
   */
  async function claimSkuReads(
    input: RequestAuthority,
    access: "required" | "granted",
    pairingId: string,
    identify: Identify,
    port: ChannelSkuReadPort,
  ): Promise<"permission" | SkuReadClaim | null> {
    const scope = await deps.authority.withAuthority(
      { ...input, operation: "claim" },
      async (authority, db) => {
        const asked = skuReadAuthority(authority, pairingId);
        if (!asked || !(await activeTcgplayerConnection(db, authority))) return null;
        await db.query(
          `UPDATE channel_connector_pairings SET sku_reads_granted=$3
           WHERE connection_id=$1 AND pairing_id=$2 AND sku_reads_granted IS DISTINCT FROM $3`,
          [authority.connectionId, asked.pairingId, access === "granted"],
        );
        const exported =
          access === "required" &&
          (
            await db.query(
              "SELECT 1 FROM channel_connector_inbound_events WHERE connection_id=$1 AND event_kind='export' LIMIT 1",
              [authority.connectionId],
            )
          ).rows.length > 0;
        const windowClosed = access === "granted" && (await skuReadWindowClosed(db, authority.connectionId, now()));
        return { accountId: authority.accountId, grantId: asked.grantId, exported, windowClosed };
      },
      identify,
    );
    if (!scope) return null;
    const { accountId } = scope;
    try {
      if (access === "required") {
        if (await port.pending(accountId)) return "permission";
        // Exports open links only for a connector that can read them, so a seller who granted only
        // order access has none yet: ask once they have exported their listings.
        return scope.exported && !(await port.linked(accountId)) ? "permission" : null;
      }
      if (scope.windowClosed) return null;
      const claimed = await port.claim({ accountId, limit: skuReadsPerClaim, leaseSeconds: skuReadLeaseSeconds });
      // One provider read per claim: only the first named product's SKUs are handed out. A SKU
      // whose product the Catalog mirror cannot name is retried later with backoff, never guessed.
      const productId = claimed.find((item) => item.productId !== null)?.productId ?? null;
      const unreadable = claimed.filter((item) => item.productId === null || item.productId !== productId);
      if (unreadable.length)
        await port.record({
          accountId,
          results: unreadable.map(({ skuId, evidenceDigest, claim }) => ({
            skuId,
            evidenceDigest,
            claim,
            outcome: { kind: "incomplete" },
          })),
        });
      const work = claimed.flatMap(({ skuId, evidenceDigest, claim, productId: named }) =>
        productId !== null && named === productId ? [{ skuId, productId, evidenceDigest, claim }] : [],
      );
      if (!work.length) return null;
      const leaseUntil = new Date(now().getTime() + skuReadLeaseSeconds * 1000);
      const issued = await deps.authority.withAuthority(
        { ...input, operation: "claim" },
        async (authority, db) => {
          const asked = skuReadAuthority(authority, pairingId);
          if (!asked || asked.grantId !== scope.grantId || authority.accountId !== accountId) return false;
          // Another poll from this pairing may have withdrawn read access while Inventory was claiming.
          if (!(await pairingGrantsSkuReads(db, authority.connectionId, asked.pairingId))) return false;
          if (!(await activeTcgplayerConnection(db, authority))) return false;
          return issueSkuReadClaims(
            db,
            { connectionId: authority.connectionId, accountId, ...asked },
            work,
            leaseUntil,
            now(),
          );
        },
        identify,
      );
      // Unissued work stays leased in Inventory and is claimed again after the lease.
      return issued ? { expiresAt: leaseUntil.getTime(), items: work } : null;
    } catch (error) {
      console.warn("[channels] a connector claim went without its SKU reads", {
        connectionId: input.connectionId,
        access,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
  /**
   * The seller's in-stock SKUs that Inventory matched, for the next price request. Like `claimSkuReads`,
   * Inventory is called outside the authority transactions, and only when a request may go out. When it
   * can't answer, prices are read only for the SKUs Channels knows itself, and the claim goes on.
   */
  async function matchedSkus(
    scope: Readonly<{ accountId: string; connectionId: string }>,
    access: "required" | "granted",
  ): Promise<readonly MatchedSku[]> {
    if (access === "granted" && !(await readMarketPace(deps.db, scope.connectionId, now())).open) return [];
    try {
      return await readMatchedSkus(deps.db, deps.skuReads?.products, scope);
    } catch (error) {
      console.warn("[channels] a connector claim went without the SKUs Inventory matched", {
        connectionId: scope.connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }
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
    /** How much of the seller's stock has fresh prices. It counts the cards a request can name, so it reads the same SKUs. */
    async readMarketCoverage(accountId: string, connectionId: string, at: Date) {
      const matched = await readMatchedSkus(deps.db, deps.skuReads?.products, { accountId, connectionId });
      return readMarketCoverage(deps.db, accountId, connectionId, at, matched);
    },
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
          };
        },
        identify,
      );
      // The committed authority transaction must release the connection stream before the canonical health hold reads it.
      // Only the server knows the active lease. Do not reserve work beyond the presented token's lifetime.
      const maxLeaseExpiresAtMs = admission.accessExpiresAtMs - 30_000;
      const insufficient = () => maxLeaseExpiresAtMs <= now().getTime() + resolved.leaseMs;
      const reads = dispatchWindows && !admission.paused && value.maxOperations !== 0 && !insufficient();
      const readsOrders = reads && value.history === "granted" && value.newOrders === true;
      const ordersDue = reads && (await salesReadBeforeChanges(deps.db, input.connectionId, now()));
      const salesFirst = readsOrders && ordersDue;
      // No change raises a quantity while orders are still to be read, or for a connector that says it reads orders
      // but can't list the ones waiting to ship. An earlier connector's list says nothing about this one.
      const raisesWait = ordersDue || (reads && value.history !== undefined && value.newOrders !== true);
      // Order reads take turns with other listing changes and Live exports, so neither a long price update nor many
      // orders hold up the other. Taking a listing off sale never waits.
      const ordersTurn = salesFirst && !(await historyReadLast(deps.db, input.connectionId));
      const reserve = async (capabilities: readonly ConnectorClaimCapability[]) =>
        !reads || insufficient()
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
              capabilities,
              letterMessages: value.letterMessages === true,
              ...(raisesWait ? { raisesWait } : {}),
              ...(salesFirst ? { unseenWaits: true } : {}),
            });
      let capabilities = value.capabilities ?? [];
      const isWriteBack = (kind: ConnectorClaimCapability) =>
        kind === "tcgplayer-tracking-writeback" || kind === "tcgplayer-ship-without-tracking";
      // A tracking update whose lease ends counts as possibly sent. One given out while the browser paired before still
      // holds the window could end that way without ever starting, so it waits in the queue instead.
      if (
        reads &&
        capabilities.some(isWriteBack) &&
        (await earlierPairingHoldsWindow(deps.db, input.connectionId, admission.pairingId, now()))
      )
        capabilities = capabilities.filter((kind) => !isWriteBack(kind));
      // Lets a connector confirm, between provider reads, that the server still authorizes them.
      const connectionState = admission.active ? ("active" as const) : ("inactive" as const);
      let reservation: Awaited<ReturnType<typeof reserve>>;
      try {
        reservation = await reserve(
          ordersTurn
            ? capabilities.filter((kind) => kind !== "publish" && kind !== "update" && kind !== "tcgplayer-live-export")
            : capabilities,
        );
      } catch (error) {
        // The connection's own events admitted this claim, but its projected row can be seconds behind them, for
        // example during a release. Nothing can be handed out until it is there, so the connector asks again. The
        // warning passes too, unless the projection has stopped.
        if (!(error instanceof OutboundSyncError) || error.code !== "connection-not-found") throw error;
        console.warn("[channels] a connector claim came before its connection's row", {
          connectionId: input.connectionId,
        });
        return { reservation: null, pollWindowSeconds: resolved.pollWindowSeconds, connectionState };
      }
      if (!reservation && !admission.paused && insufficient())
        return {
          reservation: null,
          pollWindowSeconds: resolved.pollWindowSeconds,
          requiredLeaseMs: resolved.leaseMs,
          connectionState,
        };
      // Ask for buyer messaging only when no work is waiting, so a seller who declines it still gets every other operation.
      const buyerMessages =
        !reservation &&
        dispatchWindows &&
        !admission.paused &&
        value.buyerMessages === "required" &&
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
                const setting = await db.query<{ enabled: boolean }>(
                  "SELECT enabled FROM channels_connection_shipped_message_settings WHERE connection_id=$1",
                  [authority.connectionId],
                );
                return setting.rows[0]?.enabled === false ? null : ("permission" as const);
              },
              identify,
            )
          : null;
      const permission = value.history;
      const marketAccess = value.marketEvidence;
      const readPrices = async () => {
        if (
          !deps.eventStore ||
          reservation ||
          !dispatchWindows ||
          admission.paused ||
          !marketAccess ||
          value.maxOperations === 0 ||
          !value.capabilities?.length
        )
          return null;
        const matched = await matchedSkus(
          { accountId: admission.accountId, connectionId: input.connectionId },
          marketAccess,
        );
        return deps.authority.withAuthority(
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
              matched,
            );
          },
          identify,
        );
      };
      // Prices get a turn now and then during a long import. New orders, and the changes that wait for them, come first.
      const pricesFirst =
        reads &&
        !reservation &&
        marketAccess === "granted" &&
        !ordersDue &&
        (permission !== "granted" ||
          (value.newOrders === true &&
            !(await newOrderReadDue(
              deps.db,
              { connectionId: input.connectionId, accountId: admission.accountId },
              now(),
            )))) &&
        (await marketTurnDue(deps.db, input.connectionId, now()));
      const pricesClaimed = pricesFirst ? await readPrices() : null;
      const readSkus = async () =>
        deps.skuReads &&
        !reservation &&
        dispatchWindows &&
        !admission.paused &&
        value.skuReads &&
        !(pricesClaimed && value.skuReads === "granted") &&
        value.maxOperations !== 0 &&
        value.capabilities?.length
          ? await claimSkuReads(input, value.skuReads, admission.pairingId, identify, deps.skuReads)
          : null;
      // Orders and card details take turns, so a long order import never holds up the listings review.
      // Whichever is claimed first closes the connection's window to the other.
      const skusFirst =
        !reservation &&
        !pricesClaimed &&
        !salesFirst &&
        permission === "granted" &&
        value.skuReads === "granted" &&
        (await historyReadLast(deps.db, input.connectionId));
      const skusClaimed = skusFirst ? await readSkus() : null;
      const history =
        !reservation &&
        dispatchWindows &&
        !admission.paused &&
        permission &&
        !(pricesClaimed && permission === "granted") &&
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
                  { newOrders: value.newOrders === true, shipping: value.shipping === true },
                );
                return permission === "required" ? ("permission" as const) : work;
              },
              identify,
            )
          : null;
      // It was the orders' turn, and none can be read now: their sales are being recorded, for example.
      if (ordersTurn && !reservation && !history) reservation = await reserve(capabilities);
      const skuReads = skusFirst ? skusClaimed : await readSkus();
      // One TCGplayer read per claim: outside its turn, market evidence waits while order history or SKU reads have work.
      const marketEvidence =
        pricesFirst || (history !== null && history !== "permission") || (skuReads && skuReads !== "permission")
          ? pricesClaimed
          : await readPrices();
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
          skuReads,
          marketEvidence,
          buyerMessages,
          connectionState,
        };
      }
      return {
        reservation,
        pollWindowSeconds: resolved.pollWindowSeconds,
        ...(history ? { history } : {}),
        ...(skuReads ? { skuReads } : {}),
        ...(marketEvidence ? { marketEvidence } : {}),
        ...(buyerMessages && !reservation ? { buyerMessages } : {}),
        connectionState,
      };
    },
    async report(input: RequestAuthority, value: unknown, identify: Identify) {
      await policy();
      if (isConnectorLiveMoveAdmission(value)) {
        // Journaling a run's one Move to Live precedes the move, under the same report scope as the bind.
        // Issue: https://github.com/chase-sets/chase-sets/issues/12495
        const stagedRuns = deps.stagedRuns;
        if (!stagedRuns) throw new OutboundSyncError("run-settlement-unavailable");
        await deps.authority.withAuthority(
          { ...input, operation: "report" },
          async (authority, db) => {
            if (!authority.pairingId) throw new ConnectorPairingError("invalid-credential");
            const context = await readConnectorPairingContext(db, authority.connectionId, authority.pairingId);
            // Refused before anything is journaled, so the extension sends no move and the run ends in Staged.
            if (
              await runRaisesHeldQuantity(db, {
                connectionId: authority.connectionId,
                reservationId: value.reservationId,
              })
            )
              throw new OutboundSyncError("stale-fence");
            try {
              await stagedRuns.admitConnectorReadbackMove(
                db,
                {
                  connectionId: authority.connectionId,
                  reservationId: value.reservationId,
                  claimant: { claimantKind: "connector", claimantId: authority.pairingId },
                  runId: value.liveMove.runId,
                  stagedReadback: value.liveMove.stagedReadback,
                  admittedAt: now().toISOString(),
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
      if (isConnectorStagedRunBinding(value)) {
        // Binding a connector-composed Staged run precedes any write, under the same report scope:
        // a new scope would strand every existing pairing. Issue: https://github.com/chase-sets/chase-sets/issues/12623
        const stagedRuns = deps.stagedRuns;
        if (!stagedRuns) throw new OutboundSyncError("run-settlement-unavailable");
        const refused = await deps.authority.withAuthority(
          { ...input, operation: "report" },
          async (authority, db) => {
            if (!authority.pairingId) throw new ConnectorPairingError("invalid-credential");
            // A Staged export names no seller, so a run binds only for the seller this connection already
            // answers for. No binding yet, or another seller signed in, refuses before anything is written:
            // the first binding never happens on a write. Issue: https://github.com/chase-sets/chase-sets/issues/12625
            const bound = await readTcgplayerSellerBinding(db, authority.connectionId);
            if (!bound || bound.seller !== value.seller) throw new OutboundSyncError("invalid-input");
            const context = await readConnectorPairingContext(db, authority.connectionId, authority.pairingId);
            try {
              const held = await refuseHeldRaises(db, {
                connectionId: authority.connectionId,
                reservationId: value.reservationId,
                pairingId: authority.pairingId,
                members: decodeConnectorReadbackRunBinding(value.stagedRun).members,
                at: now().toISOString(),
              });
              if (held) return true;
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
              return false;
            } catch (error) {
              if (!(error instanceof ChannelSyncRunError)) throw error;
              throw new OutboundSyncError(error.code === "invalid-input" ? "invalid-input" : "stale-fence");
            }
          },
          identify,
        );
        // What TCGplayer showed commits first. The extension writes nothing and hands the changes back.
        if (refused) throw new OutboundSyncError("invalid-input");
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
              async (payloads) => {
                await eventStore.appendToStreamInTransaction(db, {
                  streamId: `channels.seller-market-evidence-${value.requestId}`,
                  expectedVersion: "no_stream",
                  wakeSourceContextName: "channels",
                  context: sellerMarketEvidenceEventContext,
                  events: payloads.map((payload) => ({
                    eventType: "channels.seller-market-evidence.admitted",
                    payload,
                  })),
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
      if (value && typeof value === "object" && "inboundKind" in value && value.inboundKind === "sku-facts/v1") {
        let admission: SkuReadAdmission;
        try {
          admission = parseSkuReadAdmission(value);
        } catch {
          throw new ConnectorPairingError("invalid-request");
        }
        const port = deps.skuReads;
        if (!port) throw new ConnectorPairingError("unavailable");
        const accepted = await deps.authority.withAuthority(
          { ...input, operation: "ingest" },
          async (authority, db) => {
            const asked = skuReadAuthority(authority, null);
            if (
              !asked ||
              !(await pairingGrantsSkuReads(db, authority.connectionId, asked.pairingId)) ||
              !(await activeTcgplayerConnection(db, authority))
            )
              throw new ConnectorPairingError("authorization-refused");
            // Only results answering work issued to this pairing and grant are admitted, once.
            const results = await consumeSkuReadClaims(
              db,
              { connectionId: authority.connectionId, accountId: authority.accountId, ...asked },
              admission.results,
              admission.retryAfterSeconds,
              now(),
            );
            if (!results) throw new ConnectorPairingError("conflict");
            return { accountId: authority.accountId, results };
          },
          identify,
        );
        // Inventory also drops any result its own claim no longer holds.
        if (accepted.results.length) await port.record(accepted);
        return;
      }
      assertConnectorInbound(value, resolved);
      await deps.authority.withAuthority(
        { ...input, operation: "ingest" },
        async (authority, db) => {
          // No canary can be claimed any more, so a sale posted under one is refused.
          if (
            value.canaryReservationId ||
            (value.inboundKind === "order" && value.payload.records.some((record) => isCanarySalePullId(record.pullId)))
          )
            throw new ConnectorPairingError("authorization-refused");
          // The live-export consumer opens an admitted export's SKU links, so a failure there is retried.
          await admitConnectorInbound(db, input.connectionId, value, now().toISOString());
        },
        identify,
      );
    },
  };
}
export type ConnectorTransportServices = ReturnType<typeof createConnectorTransport>;
