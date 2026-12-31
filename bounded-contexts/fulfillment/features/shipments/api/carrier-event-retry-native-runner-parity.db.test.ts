import { expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PostageProviderWebhookEvent } from "@chase-sets/postage-labels";
import type { JsonObject } from "@chase-sets/primitives/json";
import { processReturnShipmentTrackingEvent } from "../../return-shipments/api/tracking-ingestion";
import { storedCarrierEvent } from "../read-model/carrier-event-retry";
import {
  all,
  append,
  configuration,
  incumbent,
  setup,
  storedIn,
  translated,
  withProbe,
  type Event,
  type Pass,
} from "./carrier-event-retry-parity.test-support";

const config = configuration();
const JOB = "job:fulfillment.carrier-event-retry";
const AT = "2026-12-20T10:00:00.000Z";
type Carried = Partial<PostageProviderWebhookEvent>;
type Stored = Readonly<{ came?: number; tries?: number; state?: string; claimed?: string; bare?: boolean }>;

it.skipIf(!config)(
  "tries carrier events again natively as the incumbent does",
  async () => {
    if (!config) throw new Error("missing carrier event retry fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const raw = pools.admin;
    const receipts: string[] = [];
    try {
      const { native, control, inc, passwords } = await setup(raw, config.marker, config.major);
      const both = [native, inc] as const;
      await withProbe(config, passwords, async (start) => {
        const note = (label: string, line: string) => receipts.push(label + "=" + line);
        const same = async (label: string) => expect(await storedIn(native), label).toEqual(await storedIn(inc));
        /** What became of each event since the last look. */
        const told = new Set<string>();
        const ends = async (label: string) => {
          const rows = await all(
            native,
            `SELECT provider_event_id || ' ' || handoff_state || ' ' || processing_result || coalesce(' ' || subject_id,'') AS line
              FROM fulfillment_postage_provider_events ORDER BY provider_event_id COLLATE "C"`,
          );
          for (const { line } of rows) {
            if (told.has(String(line))) continue;
            told.add(String(line));
            note(label, String(line));
          }
        };
        /** A pass of each over the same events, which must do and leave the same. */
        const agreed = async (label: string) => {
          const ran = await start().receipt();
          expect(translated(ran), label).toBe(await incumbent(inc));
          note(label, ran);
          await same(label);
          await ends(label);
        };
        const onBoth = async (sql: string, values: readonly unknown[] = []) => {
          for (const db of both) await db.query(sql, values);
        };
        const appended = async (stream: string, events: readonly Event[], tenant?: string) => {
          for (const db of both) await append(db, stream, events, tenant);
        };
        const facts = async (id: string, kind = "shipment") =>
          (
            await all(
              native,
              "SELECT regexp_replace(event_type,'^fulfillment[.][a-z-]+[.]','') AS kind FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
              [`fulfillment.${kind}-${id}`],
            )
          )
            .map((row) => String(row.kind))
            .join(" ");

        /** An event as the webhook left it: `came` minutes ago, claimed `tries` times. */
        const arrived = async (
          id: string,
          about: string,
          status: string | null,
          more: Carried = {},
          { came = 6, tries = 1, state = "unmatched", claimed, bare }: Stored = {},
        ) => {
          const event = {
            providerEventId: id,
            providerName: "synthetic-postage",
            providerMode: "test",
            eventKind: "tracking-status",
            providerObjectReference: "trk_" + about,
            providerShipmentId: null,
            trackingIdentifier: "tracking_" + about,
            status,
            statusDetail: null,
            message: null,
            occurredAt: "2026-12-21T01:00:00Z",
            receivedAt: "2026-12-21T01:00:05.000Z",
            payload: { id, nested: { b: 1, a: "x" } },
            ...more,
          } as PostageProviderWebhookEvent;
          await onBoth(
            `INSERT INTO fulfillment_postage_provider_events (
               provider_event_id,provider_name,provider_mode,event_kind,provider_object_reference,tracking_identifier,status,status_detail,
               occurred_at,received_at,processing_result,payload_json,payload_hash,handoff_state,receipt_version,claim_generation,
               claim_token,claim_expires_at,event_json
             ) VALUES ($1::text,$2,$3,$4,$5,$6,$7,$8,$9,now()-$10::int*interval '1 minute',$11::text,$12::jsonb,'hash_' || $1::text,$11::text,2,$13,
               CASE WHEN $14::text IS NULL THEN NULL ELSE 'token' END,now()+$14::text::interval,$15::jsonb)`,
            [
              id,
              event.providerName,
              event.providerMode,
              event.eventKind,
              event.providerObjectReference,
              event.trackingIdentifier,
              event.status,
              event.statusDetail,
              event.occurredAt,
              came,
              state,
              JSON.stringify(event.payload),
              tries,
              claimed ?? null,
              bare ? null : storedCarrierEvent(event),
            ],
          );
          return event;
        };
        const refund = (more: Carried = {}): Carried => ({ eventKind: "refund-status", ...more });
        const place = (name: string) => ({
          ...{ name, company: null, line1: "1 Main St", line2: null, city: "Austin", state: "TX", postalCode: "78701" },
          ...{ country: "US", phone: null, email: null },
        });
        const label = (of: string): Event => [
          "fulfillment.shipment.label-attached",
          {
            ...{ shippingMethod: "standard", carrierName: "USPS", labelReference: "label_" + of },
            ...{ postageProviderName: "synthetic-postage", postageProviderMode: "test", attachedAt: AT },
            ...{ postageProviderShipmentId: "parcel_" + of, postageProviderLabelId: "label_" + of },
            ...{ trackingIdentifier: "tracking_" + of, postageAmountCents: 499, postageCurrency: "USD" },
          },
        ];
        const voided = (refundStatus = "submitted"): Event => [
          "fulfillment.shipment.label-voided",
          { refundStatus, refundReference: "refund_a", voidedAt: AT },
        ];
        const step = (kind: string, payload: JsonObject = {}): Event => ["fulfillment.shipment." + kind, payload];
        const sent = step("dispatched", { dispatchedAt: AT });
        const bound = (id: string, tenant = "tnt_1", seller = "acc_seller") =>
          onBoth(
            `INSERT INTO fulfillment_shipment_tenant_resolutions (shipment_id,tenant_id,seller_account_id,status,reason_code,resolved_at)
              VALUES ($1,$2,$3,'resolved','authoritative-history',$4)`,
            [id, tenant, seller, AT],
          );
        /** A label's purchase or void, as the carrier answered it. */
        const operation = (kind: string, of: string, shipment = "shp_" + of, more: JsonObject = {}) =>
          onBoth(
            `INSERT INTO fulfillment_postage_label_operations (
               operation_key,operation_id,operation_kind,subject_kind,subject_id,tenant_id,seller_account_id,key_digest,request_hash,
               target_key,provider_name,provider_mode,idempotency_key,status,provider_invoked,provider_shipment_id,provider_label_id,
               tracking_identifier,provider_result_json,closed_reason,created_at,updated_at
             ) VALUES ($1::text,$1::text,$2,$7,$3,'tnt_1','acc_seller',$1::text,$1::text,$1::text,'synthetic-postage','test',$1::text,
               'effect-applied',true,'parcel_' || $4::text,$8,'tracking_' || $4::text,$5::jsonb,$6,$9::timestamptz,
               $9::timestamptz+interval '123 microseconds')`,
            [
              `${kind}:${of}:${shipment}`,
              kind,
              shipment,
              of,
              kind === "purchase-usps-label" ? null : JSON.stringify({ refundStatus: more.refund ?? "submitted" }),
              more.closed ?? null,
              more.subject ?? "shipment",
              more.label === null ? null : "label_" + of,
              AT,
            ],
          );
        /** A packed shipment `shp_<id>` with label `<id>`, that the label's purchase finds. */
        const shipment = async (
          id: string,
          after: readonly Event[] = [label(id)],
          {
            tenant = "tnt_1",
            seller = "acc_seller",
            bought = true,
            own = "shp_" + id,
            before = [] as readonly Event[],
          } = {},
        ) => {
          const created = step("created", {
            ...{
              shipmentId: own,
              orderId: own.replace("shp_", "ord_"),
              buyerAccountId: "acc_buyer",
              sellerAccountId: seller,
            },
            ...{ shippingOption: "standard", shippingOriginSnapshot: place("Seller"), createdAt: AT },
            ...{ shippingDestinationSnapshot: place("Buyer") },
            lines: [
              {
                ...{ lineId: "spl_1", orderLineId: "oli_1", catalogItemId: "cat_1", productId: "cat_1::", quantity: 1 },
                ...{ itemTitle: "Synthetic card", itemSubtitle: null, productSummary: null },
              },
            ],
          });
          const packed = [step("packing-started", { startedAt: AT }), step("package-prepared", { preparedAt: AT })];
          await appended("fulfillment.shipment-" + own, [created, ...before, ...packed, ...after], tenant);
          await bound(own);
          if (bought) await operation("purchase-usps-label", id, own);
        };

        // a: what a scan does to a shipment, in the order the carrier saw it.
        await agreed("a-empty");
        await shipment("on");
        await arrived("evt_a_on", "on", "in_transit");
        await shipment("in");
        await arrived("evt_a_in", "in", "Delivered", { statusDetail: "Left at the door" });
        await shipment("late");
        await arrived("evt_a_late_1", "late", "delivered", { occurredAt: "2026-12-21T09:00:00Z" });
        await arrived("evt_a_late_2", "late", "in_transit", { occurredAt: "2026-12-21T09:30:00Z" });
        await arrived("evt_a_late_3", "late", "delivered", { occurredAt: "2026-12-21T09:40:00Z" });
        await shipment("back");
        await arrived("evt_a_back", "back", "return_to_sender", { message: "No such number" });
        await shipment("lost", [label("lost"), sent]);
        await arrived("evt_a_lost", "lost", "unknown", { statusDetail: " Package lost " });
        await shipment("failed", [label("failed"), sent]);
        await arrived("evt_a_failed", "failed", "failure");
        await shipment("over", [label("over"), sent, step("delivered", { deliveredAt: AT })]);
        await arrived("evt_a_over", "over", "failure", { statusDetail: "damaged" });
        await shipment("quiet");
        await arrived("evt_a_quiet", "quiet", "pre_transit");
        await arrived("evt_a_silent", "quiet", null);
        // By the carrier's shipment alone, whose request stopped halfway.
        await shipment("parcel");
        await arrived(
          "evt_a_parcel",
          "parcel",
          "in_transit",
          { trackingIdentifier: " ", providerShipmentId: " parcel_parcel " },
          { state: "reserved" },
        );
        await shipment("page", [label("page")], { bought: false });
        await onBoth(
          `INSERT INTO fulfillment_shipment_pages (
             shipment_id,tenant_id,order_id,buyer_account_id,seller_account_id,shipping_option,status,package_status,label_status,
             tracking_identifier,postage_provider_shipment_id,postage_provider_name,postage_provider_mode,created_at,updated_at
           ) VALUES ('shp_page','tnt_1','ord_page','acc_buyer','acc_seller','standard','awaiting-label','packed','not-purchased',
             'tracking_page','parcel_page','synthetic-postage','test',now(),now())`,
        );
        await arrived("evt_a_page", "page", "delivered");
        await agreed("a-scans");
        for (const id of ["on", "in", "late", "back", "lost", "failed", "over", "page"])
          note("a-facts-" + id, await facts("shp_" + id));
        await agreed("a-again");

        // b: which events are due, and those that find nothing.
        await shipment("early", []);
        await arrived("evt_b_early", "early", "in_transit");
        await shipment("rebought", [label("rebought"), voided(), label("rebought_again")]);
        await arrived("evt_b_rebought", "rebought", "delivered");
        await arrived("evt_b_unknown", "nobody", "delivered");
        await arrived("evt_b_nameless", "nobody", "delivered", { trackingIdentifier: null });
        await shipment("live");
        await arrived("evt_b_live", "live", "delivered", { providerMode: "production" });
        await arrived("evt_b_doubtful", "doubtful", "delivered");
        await operation("purchase-usps-label", "doubtful");
        await arrived("evt_b_last", "nobody", "delivered", {}, { came: 3556, tries: 12 });
        await arrived("evt_b_never", "nobody", "delivered", {}, { came: 7000, tries: 0 });
        await arrived("evt_b_old", "nobody", "delivered", {}, { came: 7111 });
        await arrived("evt_b_soon", "nobody", "delivered", {}, { came: 4 });
        await arrived("evt_b_second", "nobody", "delivered", {}, { came: 14, tries: 2 });
        await arrived("evt_b_claimed", "nobody", "delivered", {}, { claimed: "5 minutes" });
        await arrived("evt_b_lapsed", "nobody", "delivered", {}, { claimed: "-1 seconds" });
        await arrived("evt_b_bare", "nobody", "delivered", {}, { bare: true });
        await arrived("evt_b_done", "nobody", "delivered", {}, { state: "completed" });
        await arrived("evt_b_other", "nobody", "delivered", { eventKind: "provider-event" });
        await agreed("b-due");
        const aged = (came: number, like = "%") =>
          onBoth(
            `UPDATE fulfillment_postage_provider_events SET received_at=now()-$1::int*interval '1 minute',
               claim_expires_at=now()-interval '1 second' WHERE provider_event_id LIKE $2 AND handoff_state IN ('reserved','unmatched')`,
            [came, like],
          );
        const forgotten = async () => {
          await onBoth("DELETE FROM fulfillment_postage_provider_events WHERE handoff_state<>'completed'");
          await onBoth("DELETE FROM fulfillment_return_shipment_provider_events");
        };
        await appended("fulfillment.shipment-shp_early", [label("early")]);
        await aged(16, "evt_b_early");
        await agreed("b-early-next");
        await forgotten();

        // c: an event that fails holds up nobody, and one that contradicts the records is set aside.
        const held = "shp_01K00000000000000000000001";
        const admission: JsonObject = {
          ...{
            contractVersion: "order-group-admission/v1",
            requestId: "req_1",
            sourceGeneration: 1,
            draftKey: "draft_1",
          },
          ...{ anchorShipmentId: held, anchorOrderId: "ord_01K00000000000000000000001" },
          ...{ proposedMemberOrderId: "ord_01K00000000000000000000002", groupId: "ogr_01K00000000000000000000001" },
          ...{ quoteFingerprint: "quote_1", reservedAt: AT, shipmentVersion: 1 },
        };
        const reserved: Event = ["fulfillment.shipment-group.admission-reserved", admission];
        await shipment("held", [label("held")], { own: held, before: [reserved] });
        await arrived("evt_c_held", "held", "failure");
        await shipment("odd");
        await arrived("evt_c_odd", "odd", "delivered", { trackingIdentifier: 7 as never });
        await shipment("untimed", [label("untimed"), sent]);
        await arrived("evt_c_untimed", "untimed", "delivered", {}, { came: 3556, tries: 12 });
        await onBoth(
          `UPDATE fulfillment_postage_provider_events SET event_json=event_json || '{"occurredAt":"soon"}' WHERE provider_event_id='evt_c_untimed'`,
        );
        await shipment("tenant", [label("tenant")], { tenant: "tnt_2" });
        await arrived("evt_c_tenant", "tenant", "delivered");
        await shipment("seller", [label("seller")], { seller: "acc_other" });
        await arrived("evt_c_seller", "seller", "delivered");
        await operation("purchase-usps-label", "gone");
        await bound("shp_gone");
        await arrived("evt_c_gone", "gone", "delivered");
        for (const id of ["twin_1", "twin_2"]) {
          await shipment(id, [label("twin")], { bought: false });
          await operation("purchase-usps-label", "twin", "shp_" + id);
        }
        await arrived("evt_c_twin", "twin", "delivered");
        await onBoth(
          `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions (channel_fulfillment_record_id,tenant_id,seller_account_id,status,reason_code,resolved_at)
            VALUES ('cfr_a','tnt_1','acc_seller','resolved','authoritative-history',now())`,
        );
        await operation("purchase-usps-label", "channel", "cfr_a", { subject: "channel-fulfillment-record" });
        await arrived("evt_c_channel", "channel", "delivered");
        await shipment("after");
        await arrived("evt_c_z_after", "after", "in_transit");
        await agreed("c-trouble");
        await forgotten();

        // d: how a label's refund ended.
        const refunds = async (id: string, history: readonly Event[], status = "refunded", kinds = ["void-label"]) => {
          await shipment(id, history);
          for (const kind of kinds) await operation(kind, id);
          await arrived("evt_d_" + id, id, status, refund());
        };
        await refunds("asked", [label("asked"), voided()]);
        await refunds("denied", [label("denied"), voided()], "REJECTED");
        await refunds("pending", [label("pending"), voided()], "submitted");
        await refunds("unasked", [label("unasked")], "refunded", []);
        await refunds("alone", [label("alone"), voided()], "refund_successful", []);
        await refunds("unheard", [label("unheard")]);
        await refunds("left", [label("left"), sent]);
        await refunds("orphan", [label("orphan")], "rejected", ["orphan-label-void"]);
        await refunds("next", [label("next"), voided(), label("next_again")]);
        await arrived("evt_d_next_again", "next", "refunded", refund());
        await arrived("evt_d_next_other", "next", "rejected", refund({ occurredAt: "2026-12-21T03:00:00Z" }));
        await shipment("known");
        await operation("orphan-label-void", "known", "shp_known", { refund: "refunded" });
        await arrived("evt_d_known", "known", "refunded", refund());
        await arrived("evt_d_known_other", "known", "rejected", refund());
        await shipment("used");
        await operation("orphan-label-void", "used", "shp_used", { closed: "label-in-use" });
        await arrived("evt_d_used", "used", "refunded", refund());
        await shipment("blank", [label("blank"), voided()]);
        await operation("void-label", "blank", "shp_blank", { label: null });
        await arrived("evt_d_blank", "blank", "refunded", refund());
        await shipment("foreign");
        await operation("void-label", "stray", "shp_foreign");
        await arrived("evt_d_foreign", "stray", "refunded", refund());
        // A scan is never about a void.
        await arrived("evt_d_scan", "stray", "delivered");
        await agreed("d-refunds");
        for (const id of ["asked", "denied", "alone", "unheard", "left", "next"])
          note("d-facts-" + id, await facts("shp_" + id));
        await aged(16);
        await agreed("d-again");
        await forgotten();

        // e: a scan of a return's parcel.
        const returned = async (id: string, after: readonly Event[] = [], remedy = "rmd_" + id) => {
          const metadata = {
            ...{ correlationRemedyId: "rmd_" + id, causationId: null, idempotencyKey: "request-" + id },
            policyVersion: "returns-3",
          };
          const requested: Event = [
            "fulfillment.return-shipment.requested.v2",
            {
              ...{ returnShipmentId: "rsh_" + id, remedyId: "rmd_" + id, supportRequestId: "sup_" + id, metadata },
              ...{ orderId: "ord_" + id, outboundShipmentId: "shp_" + id, affectedOrderLineIds: ["oli_1"] },
              ...{ returnDirective: "return-to-platform", shipFromSnapshot: place("Buyer"), requestedAt: AT },
              ...{ destinationSnapshot: { facilityId: "fac_a", configVersion: "v1", postalAddress: place("Returns") } },
              ...{ shipByDeadlineAt: AT, returnByDeadlineAt: AT, costPayer: "platform", packageRequirements: {} },
            },
          ];
          const ready: Event = [
            "fulfillment.return-shipment.label-ready.v1",
            {
              ...{ postageProviderName: "synthetic-postage", postageProviderMode: "test", labelReadyAt: AT, metadata },
              ...{ postageProviderShipmentId: "parcel_" + id, postageProviderLabelId: "label_" + id },
              ...{ trackingIdentifier: "tracking_" + id },
            },
          ];
          await appended("fulfillment.return-shipment-rsh_" + id, [requested, ready, ...after]);
          await onBoth(
            `INSERT INTO fulfillment_return_shipment_operator_pages (
               return_shipment_id,remedy_id,support_request_id,order_id,outbound_shipment_id,return_directive,status,facility_config_version,
               selection_policy_version,label_status,tracking_identifier,postage_provider_shipment_id,cost_payer,ship_by_deadline_at,
               return_by_deadline_at,policy_version,idempotency_key,requested_at,updated_at
             ) VALUES ('rsh_' || $1::text,$2,'sup_a','ord_a','shp_a','return-to-platform','ready-to-ship','v1','v1','ready',
               'tracking_' || $1::text,'parcel_' || $1::text,'platform',$3,$3,'returns-3','request',$3,$3)`,
            [id, remedy, AT],
          );
        };
        const move = (kind: string): Event => ["fulfillment.return-shipment." + kind + ".v1", { occurredAt: AT }];
        for (const [id, status, detail] of [
          ["accepted", "pre_transit", null],
          ["moving", "in_transit", " On its way "],
          ["home", "delivered", ""],
          ["broken", "delivered", "Arrived damaged"],
          ["mute", "unknown", null],
        ] as const) {
          // A scan that says nothing is settled without the return's history, whatever that holds.
          await returned("r_" + id, id === "mute" ? [move("unheard-of")] : []);
          await arrived("evt_e_" + id, "r_" + id, status, { statusDetail: detail, message: " From the message " });
        }
        await returned("r_order");
        await arrived("evt_e_order_1", "r_order", "delivered", { occurredAt: "2026-12-21T05:00:00Z" });
        await arrived("evt_e_order_2", "r_order", "in_transit", { occurredAt: "2026-12-21T06:00:00Z" });
        await returned("r_ended", [move("expired")]);
        await arrived("evt_e_ended", "r_ended", "in_transit");
        await returned("r_anothers", [], "rmd_other");
        await arrived("evt_e_anothers", "r_anothers", "in_transit");
        await arrived("evt_e_refund", "r_moving", "refunded", refund());
        await arrived("evt_e_nobody", "r_nobody", "in_transit");
        // What the returns' own receipts already say of an event.
        const seen = async (event: PostageProviderWebhookEvent, change = "") => {
          const deps = { commandHandler: undefined as never, streamIdFor: String };
          for (const db of both) await processReturnShipmentTrackingEvent({ db, ...deps }, event, undefined as never);
          if (change)
            await onBoth(
              `UPDATE fulfillment_return_shipment_provider_events SET ${change} WHERE provider_event_id=$1`,
              [event.providerEventId],
            );
        };
        await seen(await arrived("evt_e_known", "r_known", "in_transit"));
        await returned("r_known");
        await seen(await arrived("evt_e_done", "r_done", "in_transit"), "handoff_state='completed'");
        await seen(await arrived("evt_e_changed", "r_changed", "in_transit"), "payload_hash='another'");
        await seen(
          await arrived("evt_e_busy", "r_busy", "in_transit"),
          "handoff_state='reserved',claim_token='another',claim_expires_at=now()+interval '1 hour'",
        );
        const ran = await start().receipt();
        expect(translated(ran)).toBe(await incumbent(inc));
        note("e-returns", ran);
        // Of a scan its return refused, only the incumbent keeps a receipt that says nothing yet.
        await inc.query(
          "DELETE FROM fulfillment_return_shipment_provider_events WHERE provider_event_id IN ('evt_e_ended','evt_e_anothers') AND handoff_state='reserved'",
        );
        await same("e-returns");
        await ends("e-returns");
        for (const id of ["accepted", "moving", "home", "broken", "mute", "order", "ended", "known"])
          note("e-facts-" + id, await facts("rsh_r_" + id, "return-shipment"));
        await forgotten();

        /** Runs `work` while a native pass waits for what `lock` holds. */
        let running: Pass | undefined;
        const sessions = (more: string) =>
          all(raw, "SELECT 1 FROM pg_stat_activity WHERE usename='carrier_event_target_writer'" + more);
        const blocked = async (lock: string, work: () => Promise<void>, end = "ROLLBACK") => {
          const client = await native.connect();
          try {
            await client.query("BEGIN");
            await client.query(lock);
            running = start();
            await expect
              .poll(async () => (await sessions(" AND wait_event_type='Lock'")).length, {
                timeout: 20_000,
                interval: 50,
              })
              .toBeGreaterThan(0);
            await work();
          } finally {
            await client.query(end);
            client.release();
          }
        };
        const settled = async (label: string) => {
          await incumbent(inc);
          await same(label);
          await ends(label);
        };

        // f: a void that is written to meanwhile is read again.
        await refunds("moved", [label("moved"), voided()]);
        const touch =
          "UPDATE fulfillment_postage_label_operations SET updated_at=updated_at+interval '5 microseconds' WHERE operation_id='void-label:moved:shp_moved'";
        await inc.query(touch);
        await blocked(touch, async () => undefined, "COMMIT");
        note("f-moved-void", await running!.receipt());
        await settled("f-moved-void");

        // g: a lost claim, a lost lease, a second worker and a process that dies.
        const appending = "LOCK TABLE event_store_events IN SHARE MODE";
        const claimAs = (token: string, more = "") =>
          `UPDATE fulfillment_postage_provider_events SET claim_token=${token}${more} WHERE provider_event_id=$1`;
        await shipment("claim");
        await arrived("evt_g_claim", "claim", "in_transit");
        await blocked(appending, async () => {
          await native.query(claimAs("'another'"), ["evt_g_claim"]);
        });
        note("g-claim", await running!.receipt());
        note("g-claim-facts", await facts("shp_claim"));
        await native.query(claimAs("NULL", ",claim_generation=1,receipt_version=2"), ["evt_g_claim"]);
        note("g-claim-next", await start().receipt());
        await settled("g-claim-next");

        await shipment("lease");
        await arrived("evt_g_lease", "lease", "delivered");
        await blocked(appending, async () => {
          await control.query(
            "UPDATE platform_control_leases SET owner_id='another',fencing_token=fencing_token+1 WHERE lease_name=$1",
            [JOB],
          );
          // It learns of it when it renews.
          await new Promise((resolve) => setTimeout(resolve, 6_000));
        });
        note("g-lease", await running!.receipt());
        note("g-lease-facts", await facts("shp_lease"));
        await control.query("DELETE FROM platform_control_leases");
        // The claim that is left counts as a try, and the event waits for its next one.
        note("g-lease-too-soon", await start().receipt());
        const left = claimAs("'left'", ",claim_generation=claim_generation+1,receipt_version=receipt_version+1");
        await inc.query(left, ["evt_g_lease"]);
        await aged(16, "evt_g_%");
        await agreed("g-lease-next");

        await shipment("second");
        await arrived("evt_g_second", "second", "delivered");
        await blocked(appending, async () => {
          note("g-second", await start("another-worker").receipt());
        });
        note("g-first", await running!.receipt());
        await settled("g-both");

        await refunds("killed", [label("killed")]);
        await blocked(appending, async () => {
          await running!.crash();
        });
        await expect.poll(async () => (await sessions("")).length, { timeout: 20_000 }).toBe(0);
        note("g-killed-facts", await facts("shp_killed"));
        await control.query("DELETE FROM platform_control_leases");
        await inc.query(left, ["evt_d_killed"]);
        await aged(16, "evt_d_killed");
        await agreed("g-killed-next");
        note("g-killed-next-facts", await facts("shp_killed"));

        // h: slow appends end the pass between two events. The rest are first at the next one.
        await native.query(
          `CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$`,
        );
        await native.query(
          `CREATE TRIGGER slow BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type='fulfillment.shipment.dispatched') EXECUTE FUNCTION slow()`,
        );
        for (let n = 0; n < 8; n++) {
          await shipment("slow_" + n);
          await arrived("evt_h_" + n, "slow_" + n, "in_transit");
        }
        const [, due, , acted] = /^ran (\d+) (\d+) (\d+) failed $/.exec(await start().receipt())!.map(Number);
        note("h-slow", due === acted && due! > 1 && due! < 8 ? "some of them" : `${due} ${acted}`);
        await native.query("DROP TRIGGER slow ON event_store_events");
        note("h-rest", String(/^ran (\d+) \1 \1 failed $/.test(await start().receipt())));
        await incumbent(inc);
        await same("h-rest");
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
    expect(receipts).toEqual([
      "a-empty=ran 0 0 0 failed ",
      "a-scans=ran 13 13 13 failed ",
      "a-scans=evt_a_back completed returned shp_back",
      "a-scans=evt_a_failed completed exception-raised shp_failed",
      "a-scans=evt_a_in completed delivered shp_in",
      "a-scans=evt_a_late_1 completed delivered shp_late",
      "a-scans=evt_a_late_2 completed recorded shp_late",
      "a-scans=evt_a_late_3 completed recorded shp_late",
      "a-scans=evt_a_lost completed exception-raised shp_lost",
      "a-scans=evt_a_on completed dispatched shp_on",
      "a-scans=evt_a_over completed recorded shp_over",
      "a-scans=evt_a_page completed delivered shp_page",
      "a-scans=evt_a_parcel completed dispatched shp_parcel",
      "a-scans=evt_a_quiet completed recorded shp_quiet",
      "a-scans=evt_a_silent completed recorded shp_quiet",
      "a-facts-on=created packing-started package-prepared label-attached dispatched",
      "a-facts-in=created packing-started package-prepared label-attached dispatched delivered",
      "a-facts-late=created packing-started package-prepared label-attached dispatched delivered",
      "a-facts-back=created packing-started package-prepared label-attached dispatched returned",
      "a-facts-lost=created packing-started package-prepared label-attached dispatched exception-raised",
      "a-facts-failed=created packing-started package-prepared label-attached dispatched exception-raised",
      "a-facts-over=created packing-started package-prepared label-attached dispatched delivered",
      "a-facts-page=created packing-started package-prepared label-attached dispatched delivered",
      "a-again=ran 0 0 0 failed ",
      "b-due=ran 9 8 0 failed evt_b_last=given-up-no-subject-found",
      "b-due=evt_b_bare unmatched unmatched",
      "b-due=evt_b_claimed unmatched unmatched",
      "b-due=evt_b_done completed completed",
      "b-due=evt_b_doubtful unmatched unmatched",
      "b-due=evt_b_early unmatched unmatched",
      "b-due=evt_b_lapsed unmatched unmatched",
      "b-due=evt_b_last unmatched unmatched",
      "b-due=evt_b_live unmatched unmatched",
      "b-due=evt_b_nameless unmatched unmatched",
      "b-due=evt_b_never unmatched unmatched",
      "b-due=evt_b_old unmatched unmatched",
      "b-due=evt_b_other unmatched unmatched",
      "b-due=evt_b_rebought unmatched unmatched",
      "b-due=evt_b_second unmatched unmatched",
      "b-due=evt_b_soon unmatched unmatched",
      "b-due=evt_b_unknown unmatched unmatched",
      "b-early-next=ran 1 1 1 failed ",
      "b-early-next=evt_b_early completed dispatched shp_early",
      "c-trouble=ran 9 6 6 failed evt_c_held=shipment-held-by-its-order-group evt_c_odd=event-unreadable evt_c_untimed=given-up-shipment-refuses-event",
      "c-trouble=evt_c_channel completed recorded cfr_a",
      "c-trouble=evt_c_gone quarantined authority-mismatch",
      "c-trouble=evt_c_held unmatched unmatched",
      "c-trouble=evt_c_odd unmatched unmatched",
      "c-trouble=evt_c_seller quarantined authority-mismatch",
      "c-trouble=evt_c_tenant quarantined authority-mismatch",
      "c-trouble=evt_c_twin quarantined multiple-authority-matches",
      "c-trouble=evt_c_untimed unmatched unmatched",
      "c-trouble=evt_c_z_after completed dispatched shp_after",
      "d-refunds=ran 17 16 15 failed evt_d_foreign=shipment-refuses-event",
      "d-refunds=evt_d_alone completed refund-refunded shp_alone",
      "d-refunds=evt_d_asked completed refund-refunded shp_asked",
      "d-refunds=evt_d_blank quarantined authority-mismatch",
      "d-refunds=evt_d_denied completed refund-rejected shp_denied",
      "d-refunds=evt_d_foreign unmatched unmatched",
      "d-refunds=evt_d_known completed terminal-refund-status-ignored shp_known",
      "d-refunds=evt_d_known_other quarantined terminal-refund-status-conflict",
      "d-refunds=evt_d_left completed refund-refunded shp_left",
      "d-refunds=evt_d_next completed refund-resolved-after-rebuy shp_next",
      "d-refunds=evt_d_next_again completed terminal-refund-status-ignored shp_next",
      "d-refunds=evt_d_next_other quarantined terminal-refund-status-conflict",
      "d-refunds=evt_d_orphan completed refund-rejected shp_orphan",
      "d-refunds=evt_d_pending completed recorded shp_pending",
      "d-refunds=evt_d_scan unmatched unmatched",
      "d-refunds=evt_d_unasked completed recorded shp_unasked",
      "d-refunds=evt_d_unheard completed refund-refunded shp_unheard",
      "d-refunds=evt_d_used completed recorded shp_used",
      "d-facts-asked=created packing-started package-prepared label-attached label-voided label-refund-status-recorded",
      "d-facts-denied=created packing-started package-prepared label-attached label-voided label-refund-status-recorded",
      "d-facts-alone=created packing-started package-prepared label-attached label-voided label-refund-status-recorded",
      "d-facts-unheard=created packing-started package-prepared label-attached label-voided label-refund-status-recorded",
      "d-facts-left=created packing-started package-prepared label-attached dispatched",
      "d-facts-next=created packing-started package-prepared label-attached label-voided label-attached label-refund-status-recorded",
      "d-again=ran 2 1 0 failed evt_d_foreign=shipment-refuses-event",
      "e-returns=ran 15 13 10 failed evt_e_anothers=return-refuses-event evt_e_ended=return-refuses-event",
      "e-returns=evt_e_accepted completed return:carrier-accepted rsh_r_accepted",
      "e-returns=evt_e_anothers unmatched unmatched",
      "e-returns=evt_e_broken completed return:exception rsh_r_broken",
      "e-returns=evt_e_busy unmatched unmatched",
      "e-returns=evt_e_changed completed return:payload-hash-mismatch",
      "e-returns=evt_e_done completed return:duplicate",
      "e-returns=evt_e_ended unmatched unmatched",
      "e-returns=evt_e_home completed return:delivered rsh_r_home",
      "e-returns=evt_e_known completed return:in-transit rsh_r_known",
      "e-returns=evt_e_moving completed return:in-transit rsh_r_moving",
      "e-returns=evt_e_mute completed return:ignored rsh_r_mute",
      "e-returns=evt_e_nobody unmatched unmatched",
      "e-returns=evt_e_order_1 completed return:delivered rsh_r_order",
      "e-returns=evt_e_order_2 completed return:in-transit rsh_r_order",
      "e-returns=evt_e_refund unmatched unmatched",
      "e-facts-accepted=requested.v2 label-ready.v1 carrier-accepted.v1",
      "e-facts-moving=requested.v2 label-ready.v1 in-transit-recorded.v1",
      "e-facts-home=requested.v2 label-ready.v1 delivered.v1",
      "e-facts-broken=requested.v2 label-ready.v1 exception-raised.v1",
      "e-facts-mute=requested.v2 label-ready.v1 unheard-of.v1",
      "e-facts-order=requested.v2 label-ready.v1 delivered.v1",
      "e-facts-ended=requested.v2 label-ready.v1 expired.v1",
      "e-facts-known=requested.v2 label-ready.v1 in-transit-recorded.v1",
      "f-moved-void=ran 1 1 1 failed ",
      "f-moved-void=evt_d_moved completed refund-refunded shp_moved",
      "g-claim=ran 1 1 0 failed ",
      "g-claim-facts=created packing-started package-prepared label-attached",
      "g-claim-next=ran 1 1 1 failed ",
      "g-claim-next=evt_g_claim completed dispatched shp_claim",
      "g-lease=lease lost",
      "g-lease-facts=created packing-started package-prepared label-attached",
      "g-lease-too-soon=ran 0 0 0 failed ",
      "g-lease-next=ran 1 1 1 failed ",
      "g-lease-next=evt_g_lease completed delivered shp_lease",
      "g-second=contended",
      "g-first=ran 1 1 1 failed ",
      "g-both=evt_g_second completed delivered shp_second",
      "g-killed-facts=created packing-started package-prepared label-attached",
      "g-killed-next=ran 1 1 1 failed ",
      "g-killed-next=evt_d_killed completed refund-refunded shp_killed",
      "g-killed-next-facts=created packing-started package-prepared label-attached label-voided label-refund-status-recorded",
      "h-slow=some of them",
      "h-rest=true",
    ]);
  },
  600_000,
);
