import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ResolvedPolicy } from "@chase-sets/platform-policy/resolver";
import type { ChannelProviderRegistry } from "../../publication-port/domain/contracts";
import { readStagedHolds, retryAfterConnectorRecovery } from "../../outbound-sync/api/staged-holds";
import { connectorJournalMemberLimit, type OutboundSyncServices } from "../../outbound-sync/domain/contracts";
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
} from "../domain/transport";
import { admitConnectorInbound, createConnectorInboundReader } from "../read-model/inbound";
import type { ConnectorFeedServices } from "./runtime";
import { admitReadyToShipCanaryMember } from "../../outbound-sync/api/ready-to-ship-canary";
import { canaryPageClaim, isCanarySalePullId } from "../../outbound-sync/domain/ready-to-ship-canary";
import { assertTcgplayerOrderRecord } from "../../tcgplayer-orders/domain/contracts";
import { assertHistoryResult } from "../../tcgplayer-orders/domain/history";
import { claimHistory, settleHistory } from "../../tcgplayer-orders/read-model/history";
import { assertClosedRecord } from "../../connections/domain/validation";
import type { DerivedTcgplayerSnapshot } from "../../tcgplayer-csv/domain/derived-snapshot";
import {
  parseSkuReadResults,
  skuReadLeaseSeconds,
  skuReadsPerClaim,
  type ChannelSkuReadPort,
  type SkuListing,
  type SkuReadResult,
  type SkuReadWork,
} from "../domain/sku-reads";

type RequestAuthority = Readonly<{ token: string; connectionId: string }>;
type Identify = (identity: ConnectorIdentity) => void;
export function createConnectorTransport(
  deps: Readonly<{
    db: PgTransactionalPool;
    authority: ConnectorFeedServices;
    outboundSync: OutboundSyncServices;
    registry: ChannelProviderRegistry;
    readyToShipCanaryOwnerUserId?: string;
    resolvePolicy: () => Promise<ResolvedPolicy<ConnectorPolicy>>;
    /** Inventory's channel SKU links; absent, the connector is never asked to read SKUs. */
    skuReads?: ChannelSkuReadPort;
    now?: () => Date;
  }>,
) {
  const now = deps.now ?? (() => new Date());
  /**
   * Records whether this connector can read SKUs, then hands it due SKUs (or asks for access when
   * some are waiting). Inventory is called only after the authority transaction commits, and an
   * Inventory failure costs only this claim's SKU reads, never the claim.
   */
  async function claimSkuReads(
    input: RequestAuthority,
    access: "required" | "granted",
    pairingId: string,
    identify: Identify,
    port: ChannelSkuReadPort,
  ): Promise<"permission" | readonly SkuReadWork[] | null> {
    const accountId = await deps.authority.withAuthority(
      { ...input, operation: "claim" },
      async (authority, db) => {
        if (
          !authority.pairingId ||
          !authority.grant ||
          !authority.claimReportAllowed ||
          authority.connectionState !== "active" ||
          authority.pairingId !== pairingId
        )
          throw new ConnectorPairingError("authorization-refused");
        const connection = await db.query(
          "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer' AND status='active'",
          [authority.connectionId, authority.accountId],
        );
        if (!connection.rows.length) return null;
        await db.query(
          `UPDATE channel_connector_pairings SET sku_reads_granted=$3
           WHERE connection_id=$1 AND pairing_id=$2 AND sku_reads_granted IS DISTINCT FROM $3`,
          [authority.connectionId, authority.pairingId, access === "granted"],
        );
        return authority.accountId;
      },
      identify,
    );
    if (!accountId) return null;
    try {
      if (access === "required") return (await port.pending(accountId)) ? "permission" : null;
      const claimed = await port.claim({ accountId, limit: skuReadsPerClaim, leaseSeconds: skuReadLeaseSeconds });
      // The connector reads by product. A SKU whose product the Catalog mirror cannot name is
      // retried later with backoff instead of being guessed.
      const unreadable = claimed.filter((item) => item.productId === null);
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
      const work = claimed.flatMap(({ skuId, evidenceDigest, claim, productId }) =>
        productId === null ? [] : [{ skuId, productId, evidenceDigest, claim }],
      );
      return work.length ? work : null;
    } catch {
      return null;
    }
  }
  /**
   * Opens SKU links for the rows a seller's export listed. Rows Inventory would refuse (a field too
   * long, a SKU listed twice with different evidence) are left out rather than refusing the rest.
   * Best effort: the export is already admitted, and the next export lists the same SKUs again.
   */
  async function noteListedSkus(
    port: ChannelSkuReadPort,
    accountId: string,
    connectionId: string,
    snapshot: DerivedTcgplayerSnapshot,
  ) {
    const bySku = new Map<string, Readonly<{ skuId: string; listing: SkuListing }> | null>();
    for (const row of snapshot.parsed.rows) {
      const skuId = /^product:([1-9]\d{0,15})$/.exec(row.externalKey)?.[1];
      const field = (name: string) => {
        const value: unknown = row.referenceColumns[name];
        return typeof value === "string" && value.length <= 256 ? value : null;
      };
      const [productLine, setName, productName, number, condition] = [
        field("Product Line"),
        field("Set Name"),
        field("Product Name"),
        field("Number"),
        field("Condition"),
      ];
      if (!skuId || productLine === null || setName === null || productName === null || number === null) continue;
      if (condition === null) continue;
      const listed = { skuId, listing: { productLine, setName, productName, number, condition } };
      const previous = bySku.get(skuId);
      if (previous === undefined) bySku.set(skuId, listed);
      else if (previous && JSON.stringify(previous.listing) !== JSON.stringify(listed.listing)) bySku.set(skuId, null);
    }
    const listings = [...bySku.values()].flatMap((entry) => (entry ? [entry] : []));
    if (!listings.length) return;
    try {
      await port.noteListed({ accountId, connectionId, listings });
    } catch {
      /* The next export lists these SKUs again. */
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
    resolveTransportPolicy: policy,
    readAdmittedConnectorInboundEvents: createConnectorInboundReader(deps.db),
    async claim(
      input: RequestAuthority,
      value: unknown,
      identify: Identify,
      dispatchWindows = false,
      signedIn = false,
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
          if (signedIn && dispatchWindows && authority.connectionState === "active") {
            // This fixture hint is not proof of sign-in. Only release retry timing,
            // never dispatch pacing, and never more than once per five minutes.
            const admitted = await db.query(
              `UPDATE channel_connector_pairings SET inventory_recovery_after=$3::timestamptz + interval '5 minutes'
               WHERE connection_id=$1 AND pairing_id=$2 AND state='paired'
                 AND (inventory_recovery_after IS NULL OR inventory_recovery_after <= $3)
               RETURNING pairing_id`,
              [input.connectionId, authority.pairingId, at],
            );
            if (admitted.rows.length) await retryAfterConnectorRecovery(db, input.connectionId, at, "signed-in");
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
      if (!reservation && !admission.paused && insufficient())
        return { reservation: null, pollWindowSeconds: resolved.pollWindowSeconds, requiredLeaseMs: resolved.leaseMs };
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
      const skuReads =
        deps.skuReads &&
        !reservation &&
        dispatchWindows &&
        !admission.paused &&
        value.skuReads &&
        value.maxOperations !== 0 &&
        value.capabilities?.length
          ? await claimSkuReads(input, value.skuReads, admission.pairingId, identify, deps.skuReads)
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
          skuReads,
        };
      }
      return {
        reservation,
        pollWindowSeconds: resolved.pollWindowSeconds,
        ...(history ? { history } : {}),
        ...(skuReads ? { skuReads } : {}),
      };
    },
    async report(input: RequestAuthority, value: unknown, identify: Identify) {
      await policy();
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
        let results: readonly SkuReadResult[];
        try {
          const admission: unknown = value;
          assertClosedRecord(admission, ["inboundKind", "results"], "SKU read admission");
          results = parseSkuReadResults(admission.results);
        } catch {
          throw new ConnectorPairingError("invalid-request");
        }
        const port = deps.skuReads;
        if (!port) throw new ConnectorPairingError("unavailable");
        const accountId = await deps.authority.withAuthority(
          { ...input, operation: "ingest" },
          async (authority) => {
            if (
              !authority.pairingId ||
              !authority.grant ||
              !authority.claimReportAllowed ||
              authority.connectionState !== "active"
            )
              throw new ConnectorPairingError("authorization-refused");
            return authority.accountId;
          },
          identify,
        );
        // Each result names the claim it answers; Inventory drops any result its claim no longer holds.
        await port.record({ accountId, results });
        return;
      }
      assertConnectorInbound(value, resolved);
      const listedFor = await deps.authority.withAuthority(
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
            return null;
          }
          if (
            value.inboundKind === "order" &&
            value.payload.records.some((record) => isCanarySalePullId(record.pullId))
          )
            throw new ConnectorPairingError("authorization-refused");
          await admitConnectorInbound(db, input.connectionId, value, now().toISOString());
          // Only a connector that can read SKUs opens their links; until then imports work as before.
          if (value.inboundKind !== "export" || !deps.skuReads || !authority.pairingId) return null;
          const pairing = await db.query<{ sku_reads_granted: boolean }>(
            "SELECT sku_reads_granted FROM channel_connector_pairings WHERE pairing_id=$1",
            [authority.pairingId],
          );
          return pairing.rows[0]?.sku_reads_granted === true ? authority.accountId : null;
        },
        identify,
      );
      if (listedFor && deps.skuReads && value.inboundKind === "export")
        await noteListedSkus(deps.skuReads, listedFor, input.connectionId, value.payload);
    },
  };
}
export type ConnectorTransportServices = ReturnType<typeof createConnectorTransport>;
