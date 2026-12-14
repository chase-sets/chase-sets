import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { FulfillmentEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { upsertPostageSubjectAuthority } from "../../../support/runtime-support/postage-authority";
import { projectPickSummary } from "./pick-projection";

export function buildChannelRecordProjectionHandlers(db: PgQueryable) {
  return defineProjectorHandlers<FulfillmentEventPayloads>({
    "fulfillment.channel-fulfillment-record.created": async ({ data, tenantId }) => {
      await upsertPostageSubjectAuthority(db, {
        subjectKind: "channel-fulfillment-record",
        subjectId: data.channelFulfillmentRecordId,
        tenantId,
        sellerAccountId: data.sellerAccountId,
        resolvedAt: data.createdAt,
      });
      await db.query(projectPickSummary("created"), [data.channelFulfillmentRecordId]);
    },
    "fulfillment.channel-fulfillment-record.quarantined": async ({ data }) => {
      await db.query(
        `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
          (channel_fulfillment_record_id,status,reason_code,resolved_at)
         VALUES ($1,'quarantined','projection-identity-mismatch',$2)
         ON CONFLICT (channel_fulfillment_record_id) DO UPDATE
         SET status='quarantined',reason_code='projection-identity-mismatch'
         WHERE fulfillment_channel_fulfillment_record_tenant_resolutions.status='resolved'`,
        [data.channelFulfillmentRecordId, data.quarantinedAt],
      );
    },
  });
}
