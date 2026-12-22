import type {
  ChannelPackageDispatchedPayload,
  ChannelPackagePackedPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
  ChannelPackageWriteBackPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { channelPackageStream, type ChannelPackageEvent } from "../integrations/package-events";
import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { FulfillmentEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type PackageMemberReadModel = Readonly<{
  recordId: string;
  externalOrderReference: string;
  packedQuantityByLine: Readonly<Record<string, number>>;
  writeBacks: readonly Readonly<{
    kind: "tracking" | "shipped-no-tracking";
    labelReference: string;
    attemptKey: string;
    state: "pending" | "applied" | "rejected" | "not-sent" | "unknown";
    at: string;
    reason?: string;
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
  dispatchedAt: string | null;
  trackingIdentifier: string | null;
  publicTrackingUrl: string | null;
  members: readonly PackageMemberReadModel[];
}>;

export type ChannelPackagePage = Pick<
  ChannelPackageReadModel,
  "batchId" | "version" | "packing" | "dispatchedAt" | "trackingIdentifier" | "members"
>;

/**
 * How these packages stand, from their committed events, so a seller who just shipped a batch sees
 * it shipped without waiting for the projection.
 */
export async function readChannelPackageStates(
  db: PgQueryable,
  packageIds: readonly string[],
): Promise<ReadonlyMap<string, ChannelPackagePage>> {
  const states = new Map<string, ChannelPackageReadModel>();
  if (!packageIds.length) return states;
  const { rows } = await db.query<{
    stream_id: string;
    event_type: ChannelPackageEvent["eventType"];
    payload: ChannelPackageEvent["payload"];
  }>(
    `SELECT stream_id, event_type, payload FROM event_store_events
      WHERE stream_id = ANY($1::text[])
      ORDER BY stream_id, stream_version`,
    [packageIds.map(channelPackageStream)],
  );
  for (const { event_type: eventType, payload } of rows) {
    const previous = states.get(payload.packageId) ?? null;
    states.set(payload.packageId, applyChannelPackageEvent(previous, { eventType, payload }));
  }
  return states;
}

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
  event: Pick<ChannelPackageEvent, "eventType" | "payload">,
): ChannelPackageReadModel {
  if (event.eventType === "fulfillment.channel-package.packed") {
    const data = event.payload as ChannelPackagePackedPayload;
    // A voided label's package may be bought again in another batch, with other orders: it starts over.
    const sameBatch = previous && (previous.batchId === data.batchId || previous.dispatchedAt);
    const members = sameBatch ? previous.members : membersFromPacked(data);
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
      dispatchedAt: previous?.dispatchedAt ?? null,
      trackingIdentifier: previous?.trackingIdentifier ?? null,
      publicTrackingUrl: previous?.publicTrackingUrl ?? null,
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
  if (event.eventType === "fulfillment.channel-package.dispatched") {
    const data = event.payload as ChannelPackageDispatchedPayload;
    return {
      ...previous,
      version: data.packageVersion,
      dispatchedAt: data.occurredAt,
      labelReference: data.labelReference,
      trackingIdentifier: data.trackingIdentifier,
      publicTrackingUrl: data.publicTrackingUrl ?? null,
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
                  state: writeBack.state,
                  at: data.occurredAt,
                  ...(writeBack.reason ? { reason: writeBack.reason } : {}),
                },
              ],
            }
          : member;
      }),
    };
  }
  if (event.eventType === "fulfillment.channel-package.write-back-retry-queued") {
    const data = event.payload as ChannelPackageWriteBackRetryQueuedPayload;
    return {
      ...previous,
      version: data.packageVersion,
      members: previous.members.map((member) =>
        member.recordId !== data.recordId
          ? member
          : {
              ...member,
              writeBacks: [
                ...member.writeBacks,
                {
                  kind: data.kind,
                  labelReference: data.labelReference,
                  attemptKey: data.attemptKey,
                  state: "pending" as const,
                  at: data.occurredAt,
                },
              ],
            },
      ),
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
              writeBack.attemptKey === data.attemptKey
                ? {
                    ...writeBack,
                    state: data.state,
                    at: data.occurredAt,
                    ...(data.reason ? { reason: data.reason } : {}),
                  }
                : writeBack,
            ),
          },
    ),
  };
}

/** SQL projection for seller reads; the event stream remains the source of truth. */
export function buildChannelPackageProjectionHandlers(db: PgQueryable) {
  return defineProjectorHandlers<
    Pick<
      FulfillmentEventPayloads,
      | "fulfillment.channel-package.packed"
      | "fulfillment.channel-package.dispatched"
      | "fulfillment.channel-package.write-back-retry-queued"
      | "fulfillment.channel-package.write-back-recorded"
    >
  >({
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
           packing=EXCLUDED.packing,members=EXCLUDED.members,updated_at=EXCLUDED.updated_at
         WHERE fulfillment_channel_package_pages.package_version < EXCLUDED.package_version`,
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
    "fulfillment.channel-package.dispatched": async ({ data }: { data: ChannelPackageDispatchedPayload }) => {
      await db.query(
        `UPDATE fulfillment_channel_package_pages
         SET package_version=$2,label_reference=$3,dispatched_at=$4,tracking_identifier=$5,public_tracking_url=$6,updated_at=$4,
             members=(SELECT COALESCE(jsonb_agg(
               CASE WHEN dispatch.value IS NULL THEN stored.value
               ELSE jsonb_set(stored.value,'{writeBacks}',
                 COALESCE(stored.value->'writeBacks','[]'::jsonb) || jsonb_build_array(jsonb_build_object(
                   'kind',dispatch.value->>'kind','labelReference',$3::text,
                   'attemptKey',dispatch.value->>'attemptKey',
                   'state',COALESCE(dispatch.value->>'state','pending'),'at',$8::text
                 ) || CASE WHEN dispatch.value ? 'reason'
                   THEN jsonb_build_object('reason',dispatch.value->>'reason') ELSE '{}'::jsonb END))
               END ORDER BY stored.position),'[]'::jsonb)
               FROM jsonb_array_elements(members) WITH ORDINALITY AS stored(value, position)
               LEFT JOIN LATERAL (
                 SELECT candidate AS value FROM jsonb_array_elements($7::jsonb) candidate
                  WHERE candidate->>'recordId'=stored.value->>'recordId' LIMIT 1
               ) dispatch ON true)
         WHERE package_id=$1 AND package_version=$2-1`,
        [
          data.packageId,
          data.packageVersion,
          data.labelReference,
          data.occurredAt,
          data.trackingIdentifier,
          data.publicTrackingUrl ?? null,
          JSON.stringify(data.members),
          data.occurredAt,
        ],
      );
    },
    "fulfillment.channel-package.write-back-retry-queued": async ({
      data,
    }: {
      data: ChannelPackageWriteBackRetryQueuedPayload;
    }) => {
      await db.query(
        `UPDATE fulfillment_channel_package_pages
         SET package_version=$2,updated_at=$3,
             members=(SELECT COALESCE(jsonb_agg(
               CASE WHEN member->>'recordId'=$4 THEN
                 jsonb_set(member,'{writeBacks}',COALESCE(member->'writeBacks','[]'::jsonb) || jsonb_build_array(jsonb_build_object(
                   'kind',$5::text,'labelReference',$6::text,'attemptKey',$7::text,'state','pending','at',$8::text
                 )))
               ELSE member END
             ),'[]'::jsonb) FROM jsonb_array_elements(members) member)
         WHERE package_id=$1 AND package_version=$2-1`,
        [
          data.packageId,
          data.packageVersion,
          data.occurredAt,
          data.recordId,
          data.kind,
          data.labelReference,
          data.attemptKey,
          data.occurredAt,
        ],
      );
    },
    "fulfillment.channel-package.write-back-recorded": async ({ data }: { data: ChannelPackageWriteBackPayload }) => {
      await db.query(
        `UPDATE fulfillment_channel_package_pages
         SET package_version=$2,updated_at=$3,
             members=(SELECT COALESCE(jsonb_agg(
               CASE WHEN member->>'recordId'=$4 THEN
                 jsonb_set(member,'{writeBacks}',COALESCE((SELECT jsonb_agg(
                   CASE WHEN write_back->>'attemptKey'=$5
                     THEN write_back || jsonb_build_object('state',$6::text,'at',$7::text)
                       || CASE WHEN $8::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reason',$8::text) END
                       || CASE WHEN $9::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('operationId',$9::text) END
                     ELSE write_back END
                 ) FROM jsonb_array_elements(COALESCE(member->'writeBacks','[]'::jsonb)) write_back),'[]'::jsonb))
               ELSE member END
             ),'[]'::jsonb) FROM jsonb_array_elements(members) member)
         WHERE package_id=$1 AND package_version=$2-1`,
        [
          data.packageId,
          data.packageVersion,
          data.occurredAt,
          data.recordId,
          data.attemptKey,
          data.state,
          data.occurredAt,
          data.reason ?? null,
          data.operationId ?? null,
        ],
      );
    },
  });
}
