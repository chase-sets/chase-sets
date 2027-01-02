import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { parseTcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { readListingsInPlace } from "../../outbound-sync/api/listings-in-place";
import { tcgplayerLocalSnapshotRowCeiling } from "../../tcgplayer-csv/domain/contracts";
import {
  readAppliedListingMembership,
  readExtensionLiveChanges,
  readSnapshotRowsById,
} from "../../tcgplayer-csv/read-model/queries";
import { APPLIED_MEMBERSHIP_UNAVAILABLE, type ClaimedChannelStateRead } from "../domain/contracts";
import type { SnapshotAgeMetadata } from "../domain/snapshot-age";

/**
 * Reads the snapshot rows Chase Sets manages: every linked or applied listing's SKU. The rest of the seller's
 * inventory is counted, never loaded, so the size of the seller's store does not limit reconciliation.
 */
export async function readPersistedClaimedState(
  db: PgQueryable,
  input: Readonly<{
    connectionId: string;
    snapshots: readonly SnapshotAgeMetadata[];
    freshness: ClaimedChannelStateRead["freshness"];
    externalListingIds: readonly string[];
    maxAppliedRows?: number;
  }>,
): Promise<ClaimedChannelStateRead> {
  const unavailable = (reason = "claimed-material-unavailable"): ClaimedChannelStateRead => ({
    sourceAuthority: { kind: "declared-incomplete", reason },
    freshness: input.freshness,
    snapshotId: input.snapshots[0]?.snapshotId ?? "",
    rows: [],
    appliedChannelListingIds: [],
  });
  if (input.freshness !== "current" || !input.snapshots[0]) return unavailable();
  const membership = {
    connectionId: input.connectionId,
    // Every listing Chase Sets ever applied counts here, withdrawn ones included.
    maxRows: input.maxAppliedRows ?? tcgplayerLocalSnapshotRowCeiling,
  };
  const imported = await readAppliedListingMembership(db, membership);
  const moved = await readExtensionLiveChanges(db, membership);
  const inPlace = await readListingsInPlace(db, membership);
  const found = new Map(inPlace?.map((listing) => [listing.channelListingId, listing]));
  // An export that later showed the listing in place says which values count now. When Chase Sets last changed it
  // stays as it was: finding a listing in place changes nothing, so it explains no drop.
  const changes =
    moved?.map((change) => {
      const listing = found.get(change.channelListingId);
      if (listing?.materialIdentity !== change.materialIdentity) return change;
      const { priceAmountMinor, quantity, writtenAt } = listing;
      return { ...change, provenAt: change.provenAt ?? writtenAt, priceAmountMinor, quantity };
    }) ?? null;
  const sent = new Set([...(changes ?? []), ...(inPlace ?? [])].map((change) => change.channelListingId));
  const applied =
    imported && changes && inPlace
      ? [
          ...imported.filter((member) => !sent.has(member.channelListingId)),
          ...[...new Map([...changes, ...inPlace].map((change) => [change.channelListingId, change])).values()].map(
            ({ channelListingId, materialIdentity }) => ({ channelListingId, materialIdentity }),
          ),
        ]
      : null;
  const externalKeys = managedExternalKeys([
    ...input.externalListingIds,
    ...(applied ?? []).map((member) => member.materialIdentity),
  ]);
  const materials = await Promise.all(
    input.snapshots.slice(0, 2).map((snapshot) =>
      readSnapshotRowsById(db, {
        snapshotId: snapshot.snapshotId,
        maxRows: tcgplayerLocalSnapshotRowCeiling,
        externalKeys,
      }),
    ),
  );
  if (
    materials.some(
      (material, index) =>
        !material ||
        material.snapshot.connectionId !== input.connectionId ||
        material.snapshot.surface !== "live" ||
        material.snapshot.snapshotId !== input.snapshots[index]!.snapshotId ||
        material.snapshot.snapshotGeneration !== input.snapshots[index]!.snapshotGeneration ||
        material.snapshot.capturedAt !== input.snapshots[index]!.capturedAt ||
        material.membershipCompleteness.kind !== "complete",
    )
  )
    return unavailable();
  if (!applied || !changes || !inPlace) return unavailable(APPLIED_MEMBERSHIP_UNAVAILABLE);
  const current = materials[0]!;
  return {
    sourceAuthority: {
      kind: "present-rows",
      collectedCount: current.rows.length,
      snapshotRowTotal: current.snapshot.parsedRowCount,
    },
    freshness: "current",
    snapshotId: current.snapshot.snapshotId,
    rows: current.rows,
    appliedChannelListingIds: applied.map((member) => member.channelListingId),
    appliedMaterialIdentities: applied,
    extensionChanges: { capturedAt: current.snapshot.capturedAt, changes },
    inPlace,
    pair: materials[1]
      ? { previousRows: materials[1].rows, from: materials[1].snapshot.capturedAt, to: current.snapshot.capturedAt }
      : null,
  };
}

/** A SKU is stored bare or as `product:<sku>`; pair accounting must see both to tell that a sale is ambiguous. */
function managedExternalKeys(externalListingIds: readonly string[]): readonly string[] {
  const keys = new Set<string>();
  for (const externalListingId of externalListingIds) {
    const key = parseTcgplayerExternalListingId(externalListingId)?.externalKey;
    if (!key) continue;
    const sku = key.startsWith("product:") ? key.slice("product:".length) : key;
    keys.add(sku).add(`product:${sku}`);
  }
  return [...keys];
}
