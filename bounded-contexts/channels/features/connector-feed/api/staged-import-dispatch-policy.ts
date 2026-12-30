import { createHash } from "node:crypto";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { tcgplayerStagedImportDispatchPolicy } from "../domain/staged-import-policy";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import {
  decodeStagedImportDispatchPolicy,
  decodeStagedImportDispatchPolicyResponse,
  stagedImportDispatchApplicability,
  stagedImportDispatchPolicyKey,
  StagedImportDispatchError,
  stagedImportMaxBatchRows,
} from "../domain/staged-import-dispatch-policy";
import { readTcgplayerSellerBinding } from "../../tcgplayer-orders/read-model/seller-binding";
import { ConnectorPairingError } from "../domain/contracts";
import { connectorRecord, connectorString } from "../../../support/request-support/connector-oauth";
import type { ConnectorFeedServices } from "./runtime";
import { tcgplayerStagedImportPolicy } from "../../tcgplayer-csv/domain/policy";
import { readStagedLiveBasis } from "./staged-live-basis";

/**
 * `current` is the claimed membership a Staged basis is composed for; `sparse-staged` adds each member's Live basis
 * and Chase Sets' own last proven price, which an extension that reads a sparse Staged inventory asks for, and
 * `staged-leftovers` also what Chase Sets' own unfinished uploads may have left in Staged. An installed extension
 * keeps asking for the basis it was built with, so it never meets fields it does not know.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export const stagedImportDispatchBases = ["current", "sparse-staged", "staged-leftovers"] as const;
export type StagedImportDispatchBasis = (typeof stagedImportDispatchBases)[number];

export function createStagedImportDispatchPolicyReader(eventStore: EventStore, authority: ConnectorFeedServices) {
  return async (
    token: string,
    query: unknown,
    identify: Parameters<ConnectorFeedServices["withAuthority"]>[2],
    basis: StagedImportDispatchBasis | null = null,
  ) => {
    const input = connectorRecord(query, ["reservationId", "requestNonce"]);
    const reservationId = connectorString(input.reservationId);
    const requestNonce = connectorString(input.requestNonce);
    if (!/^[a-f0-9]{32}$/.test(requestNonce)) throw new ConnectorPairingError("invalid-request");
    return authority.withGrantAuthority(
      token,
      async (current, db) => {
        if (current.connectionState !== "active" || !current.pairingId)
          throw new ConnectorPairingError("authorization-refused");
        const at = new Date().toISOString();
        // Reservation membership is producer-owned; this read never reserves, renews or reports it.
        const reserved = await db.query<{ valid: boolean }>(
          `SELECT count(*) > 0 AND bool_and(COALESCE(connection_id=$2 AND claimant_kind='connector'
          AND claim_owner_id=$3 AND status='in-flight' AND claimed_until > $4, false)) AS valid
         FROM channel_outbound_operations WHERE reservation_id=$1`,
          [reservationId, current.connectionId, current.pairingId, at],
        );
        if (reserved.rows[0]?.valid !== true) throw new ConnectorPairingError("authorization-refused");
        const policy = await resolveStagedImportDispatchPolicy(eventStore, db, at);
        const dispatch = decodeStagedImportDispatchPolicyResponse({
          schemaVersion: 1,
          policyKey: stagedImportDispatchPolicyKey,
          unit: "seconds",
          applicability: stagedImportDispatchApplicability,
          connectionId: current.connectionId,
          pairingId: current.pairingId,
          reservationId,
          requestNonce,
          policy,
        });
        if (!basis) return dispatch;
        const batch = await createPolicyRuntime({ eventStore, db }).resolvePolicy(tcgplayerStagedImportPolicy, { at });
        const maxRows = Math.min(stagedImportMaxBatchRows, batch.value.maxRowsPerBatch);
        // The seller this connection answers for, which the extension must find signed in before it reads
        // Staged; null until order history or market evidence has confirmed one.
        const seller = (await readTcgplayerSellerBinding(db, current.connectionId))?.seller ?? null;
        // A Catalog product number is not a SKU. Only return a seller's own publication link,
        // and only while the exact claimed desire is still current.
        const members = await db.query<Record<string, unknown>>(
          `SELECT o.operation_id AS "operationId", o.attempt_id AS "attemptId",
                  o.claim_generation::text AS "claimGeneration",
                  CASE WHEN o.sent_claim_generation=o.claim_generation THEN o.sent_payload_digest
                    ELSE o.payload_digest END AS "payloadDigest",
                  o.source_desired_state_sequence::text AS "desiredStateSequence",
                  o.channel_listing_id AS "channelListingId", o.listing_revision::text AS "listingRevision",
                  l.external_listing_id AS "externalListingId", l.listing_id IS NOT NULL AS "current"
             FROM channel_outbound_operations o
             LEFT JOIN channels_channel_listing_links l
               ON l.connection_id=o.connection_id AND l.channel_listing_id=o.channel_listing_id
              AND l.listing_id=o.listing_id AND l.last_desired_state_sequence=o.source_desired_state_sequence
              AND l.last_desired_listing_revision=o.listing_revision AND l.last_desired_intent=o.operation_kind
              AND l.last_desired_state_hash=o.source_desired_state_hash AND l.publish_state <> 'blocked'
            WHERE o.reservation_id=$1 AND o.connection_id=$2 AND o.claim_owner_id=$3
              AND o.claimant_kind='connector' AND o.status='in-flight' AND o.claimed_until > $4
            ORDER BY o.operation_id LIMIT $5`,
          [reservationId, current.connectionId, current.pairingId, at, maxRows + 1],
        );
        if (basis === "current") return { dispatch, maxRows, members: members.rows, seller };
        const live = await readStagedLiveBasis(db, {
          connectionId: current.connectionId,
          at,
          members: members.rows as { channelListingId: string; externalListingId: string | null }[],
        });
        return {
          dispatch,
          maxRows,
          members: members.rows.map((row) => {
            const { stagedLeftovers, ...known } = live.get(row.channelListingId as string)!;
            return { ...row, ...known, ...(basis === "staged-leftovers" ? { stagedLeftovers } : {}) };
          }),
          seller,
        };
      },
      identify,
    );
  };
}

export async function resolveStagedImportDispatchPolicy(eventStore: EventStore, db: PgQueryable, at: string) {
  try {
    await db.query("LOCK TABLE platform_policy_documents IN SHARE MODE");
    const resolved = await createPolicyRuntime({ eventStore, db }).resolvePolicy(tcgplayerStagedImportDispatchPolicy, {
      at,
    });
    if (resolved.source !== "policy" || !resolved.documentId || !resolved.effectiveFrom) throw new Error();
    const selected = (
      await db.query<{ event_id: string | null }>(
        `SELECT (SELECT h.event_id FROM platform_policy_document_history h
       WHERE h.document_id=d.document_id ORDER BY h.history_id DESC LIMIT 1) AS event_id
       FROM platform_policy_documents d WHERE d.document_id=$1`,
        [resolved.documentId],
      )
    ).rows[0];
    if (!selected?.event_id) throw new Error();
    const value = decodeStagedImportDispatchPolicy(resolved.value);
    return {
      source: "policy" as const,
      documentId: resolved.documentId,
      effectiveFrom: resolved.effectiveFrom,
      effectiveUntil: resolved.effectiveUntil,
      resolvedAt: resolved.resolvedAt,
      value,
      revision: createHash("sha256")
        .update(
          canonicalJson([
            stagedImportDispatchPolicyKey,
            "TcgplayerStagedImportDispatchPolicy/v1",
            "seconds",
            stagedImportDispatchApplicability,
            resolved.documentId,
            resolved.effectiveFrom,
            resolved.effectiveUntil,
            selected.event_id,
            value,
          ]),
        )
        .digest("hex"),
    };
  } catch {
    throw new StagedImportDispatchError("staged-import-policy-unavailable");
  }
}
