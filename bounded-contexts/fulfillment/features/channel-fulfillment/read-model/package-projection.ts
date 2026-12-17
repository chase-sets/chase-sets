import type {
  ChannelPackageDispatchedPayload,
  ChannelPackageLabelVoidedPayload,
  ChannelPackagePackedPayload,
  ChannelPackageWriteBackPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { ChannelPackageEvent } from "../integrations/package-events";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type PackageMemberReadModel = Readonly<{
  recordId: string;
  externalOrderReference: string;
  packedQuantityByLine: Readonly<Record<string, number>>;
  writeBacks: readonly Readonly<{
    kind: "tracking" | "shipped-no-tracking";
    labelReference: string;
    attemptKey: string;
    state: "pending" | "applied" | "rejected" | "unknown";
  }>[];
}>;

export type ChannelPackageReadModel = Readonly<{
  packageId: string;
  batchId: string;
  purchaseRecordId: string;
  sellerAccountId: string;
  version: number;
  packing: "awaiting-packing" | "packing" | "packed";
  labelReference: string | null;
  labelVoidedAt: string | null;
  dispatchedAt: string | null;
  trackingIdentifier: string | null;
  members: readonly PackageMemberReadModel[];
}>;

function membersFromPacked(data: ChannelPackagePackedPayload): PackageMemberReadModel[] {
  return data.members.map((member) => ({
    recordId: member.recordId,
    externalOrderReference: member.externalOrderReference,
    packedQuantityByLine: Object.fromEntries(member.lines.map((line) => [line.lineId, line.packedQuantity])),
    writeBacks: [],
  }));
}

export function applyChannelPackageEvent(
  previous: ChannelPackageReadModel | null,
  event: ChannelPackageEvent,
): ChannelPackageReadModel {
  if (event.eventType === "fulfillment.channel-package.packed") {
    const data = event.payload as ChannelPackagePackedPayload;
    const members = previous?.members ?? membersFromPacked(data);
    return {
      packageId: data.packageId,
      batchId: data.batchId,
      purchaseRecordId: data.purchaseRecordId,
      sellerAccountId: data.sellerAccountId,
      version: data.packageVersion,
      packing:
        data.mode === "all" ||
        data.members.every((member) => member.lines.every((line) => line.packedQuantity === line.quantity))
          ? "packed"
          : "packing",
      labelReference: previous?.labelReference ?? null,
      labelVoidedAt: previous?.labelVoidedAt ?? null,
      dispatchedAt: previous?.dispatchedAt ?? null,
      trackingIdentifier: previous?.trackingIdentifier ?? null,
      members: members.map((member) => {
        const update = data.members.find((candidate) => candidate.recordId === member.recordId);
        if (!update) return member;
        return {
          ...member,
          externalOrderReference: update.externalOrderReference,
          packedQuantityByLine: Object.fromEntries(update.lines.map((line) => [line.lineId, line.packedQuantity])),
        };
      }),
    };
  }
  if (!previous) throw new Error("A package lifecycle event requires its package state.");
  if (event.eventType === "fulfillment.channel-package.label-voided") {
    const data = event.payload as ChannelPackageLabelVoidedPayload;
    return { ...previous, version: data.packageVersion, labelReference: null, labelVoidedAt: data.voidedAt };
  }
  if (event.eventType === "fulfillment.channel-package.dispatched") {
    const data = event.payload as ChannelPackageDispatchedPayload;
    return {
      ...previous,
      version: data.packageVersion,
      dispatchedAt: data.occurredAt,
      labelReference: data.labelReference,
      trackingIdentifier: data.trackingIdentifier,
      members: previous.members.map((member) => {
        const writeBack = data.members.find((candidate) => candidate.recordId === member.recordId);
        return writeBack
          ? {
              ...member,
              writeBacks: [
                ...member.writeBacks,
                {
                  kind: writeBack.kind,
                  labelReference: data.labelReference,
                  attemptKey: writeBack.attemptKey,
                  state: "pending" as const,
                },
              ],
            }
          : member;
      }),
    };
  }
  const data = event.payload as ChannelPackageWriteBackPayload;
  return {
    ...previous,
    version: data.packageVersion,
    members: previous.members.map((member) =>
      member.recordId !== data.recordId
        ? member
        : {
            ...member,
            writeBacks: member.writeBacks.map((writeBack) =>
              writeBack.attemptKey === data.attemptKey ? { ...writeBack, state: data.state } : writeBack,
            ),
          },
    ),
  };
}

/** SQL projection for seller reads; the event stream remains the source of truth. */
export function buildChannelPackageProjectionHandlers(db: PgQueryable) {
  return {
    "fulfillment.channel-package.packed": async ({
      data,
      tenantId,
    }: {
      data: ChannelPackagePackedPayload;
      tenantId: string;
    }) => {
      const members = data.members.map((member) => ({
        recordId: member.recordId,
        externalOrderReference: member.externalOrderReference,
        packedQuantityByLine: Object.fromEntries(member.lines.map((line) => [line.lineId, line.packedQuantity])),
        writeBacks: [],
      }));
      await db.query(
        `INSERT INTO fulfillment_channel_package_pages
          (package_id,batch_id,purchase_record_id,tenant_id,seller_account_id,package_version,packing,members,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
         ON CONFLICT (package_id) DO UPDATE SET package_version=EXCLUDED.package_version,
           packing=EXCLUDED.packing,members=EXCLUDED.members,updated_at=EXCLUDED.updated_at`,
        [
          data.packageId,
          data.batchId,
          data.purchaseRecordId,
          tenantId,
          data.sellerAccountId,
          data.packageVersion,
          data.mode === "all" ? "packed" : "packing",
          JSON.stringify(members),
          data.occurredAt,
        ],
      );
    },
    "fulfillment.channel-package.label-voided": async ({ data }: { data: ChannelPackageLabelVoidedPayload }) => {
      await db.query(
        `UPDATE fulfillment_channel_package_pages
         SET package_version=$2,label_reference=NULL,label_voided_at=$3,updated_at=$3
         WHERE package_id=$1 AND package_version=$2-1`,
        [data.packageId, data.packageVersion, data.voidedAt],
      );
    },
    "fulfillment.channel-package.dispatched": async ({ data }: { data: ChannelPackageDispatchedPayload }) => {
      await db.query(
        `UPDATE fulfillment_channel_package_pages
         SET package_version=$2,label_reference=$3,dispatched_at=$4,tracking_identifier=$5,
             members=COALESCE(members,'[]'::jsonb) || $6::jsonb,updated_at=$4
         WHERE package_id=$1 AND package_version=$2-1`,
        [
          data.packageId,
          data.packageVersion,
          data.labelReference,
          data.occurredAt,
          data.trackingIdentifier,
          JSON.stringify(data.members),
        ],
      );
    },
    "fulfillment.channel-package.write-back-recorded": async ({ data }: { data: ChannelPackageWriteBackPayload }) => {
      await db.query(
        `UPDATE fulfillment_channel_package_pages
         SET package_version=$2,updated_at=$3,
             members=COALESCE(members,'[]'::jsonb)
         WHERE package_id=$1`,
        [data.packageId, data.packageVersion, data.occurredAt],
      );
    },
  };
}
