import { describe, expect, it } from "vitest";
import { channelLabelVoidDigest } from "../../shipments/read-model/postage-operation-authority";
import { channelFulfillmentRecordId } from "../domain/record";
import { postageShare, readOrderPostage } from "../read-model/order-postage";

const order = (externalOrderReference: string) => ({
  connectionId: "chn_1",
  providerKey: "tcgplayer",
  externalOrderReference,
});

describe("order postage", () => {
  it("splits a shared label to the cent", () => {
    const shares = [0, 1, 2].map((position) => postageShare(500, 3, position));
    expect(shares).toEqual([167, 167, 166]);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBe(500);
  });

  it("answers in the order asked, and tells an order with no label from one whose label is not settled", async () => {
    const [first, second, alone, buying] = ["A-1", "A-2", "A-3", "A-4"].map((ref) =>
      channelFulfillmentRecordId({ ...order(ref), accountId: "acc_1" }),
    );
    const db = {
      query: async () => ({
        rows: [
          { lead: first, orders: [first, second], cents: 501, voided: null },
          { lead: alone, orders: null, cents: 78, voided: null },
          // Every standing purchase comes back a second time, without its price.
          { lead: alone, orders: null, cents: null, voided: null },
          { lead: buying, orders: null, cents: null, voided: null },
        ],
      }),
    };
    const input = { tenantId: "tnt_1", accountId: "acc_1", orders: ["A-3", "A-9", "A-2", "A-1", "A-4"].map(order) };
    expect(await readOrderPostage(db as never, input)).toEqual([78, "none", 250, 251, null]);
  });

  it("adds a label given up without a refund to the one that replaced it, and leaves out a refunded one", async () => {
    const [first, second, refunded, asked] = ["A-1", "A-2", "A-3", "A-4"].map((ref) =>
      channelFulfillmentRecordId({ ...order(ref), accountId: "acc_1" }),
    );
    const db = {
      query: async (_sql: string, values: readonly unknown[]) =>
        values.length === 4
          ? {
              rows: [
                { key_digest: channelLabelVoidDigest("pop_lost"), status: "failed-safe" },
                { key_digest: channelLabelVoidDigest("pop_refunded"), status: "effect-applied" },
                { key_digest: channelLabelVoidDigest("pop_asked"), status: "invoking" },
              ],
            }
          : {
              rows: [
                { lead: first, orders: [first, second], cents: 100, voided: "pop_lost" },
                { lead: first, orders: [first], cents: 501, voided: null },
                { lead: second, orders: [second], cents: 400, voided: "pop_refunded" },
                { lead: refunded, orders: [refunded], cents: 400, voided: "pop_refunded" },
                { lead: asked, orders: [asked], cents: 400, voided: "pop_asked" },
              ],
            },
    };
    const input = { tenantId: "tnt_1", accountId: "acc_1", orders: ["A-1", "A-2", "A-3", "A-4"].map(order) };
    // The last one's postage may still come back, so its cost is not known either way.
    expect(await readOrderPostage(db as never, input)).toEqual([551, 50, "none", null]);
  });

  it("adds a return label to what the order was sent with, unless it was refunded", async () => {
    const refs = ["A-1", "A-2", "A-3", "A-4", "A-5"];
    const [kept, refunded, refused, buying, alone] = refs.map((ref) =>
      channelFulfillmentRecordId({ ...order(ref), accountId: "acc_1" }),
    );
    const sent = [kept, refunded, refused, buying].map((lead) => ({ lead, orders: null, cents: 100, voided: null }));
    const returned = (lead: string | undefined, purchase: string, cents: number | null) => ({
      lead,
      orders: null,
      cents,
      voided: null,
      returned: purchase,
    });
    const db = {
      query: async (_sql: string, values: readonly unknown[]) =>
        values.length === 4
          ? {
              rows: [
                { key_digest: channelLabelVoidDigest("pop_refunded"), status: "effect-applied" },
                { key_digest: channelLabelVoidDigest("pop_refused"), status: "failed-safe" },
              ],
            }
          : {
              rows: [
                ...sent,
                returned(kept, "pop_kept", 499),
                returned(refunded, "pop_refunded", 499),
                returned(refused, "pop_refused", 499),
                returned(buying, "pop_buying", null),
                // This order's own postage was not bought here, so its whole cost is still not known.
                returned(alone, "pop_alone", 499),
              ],
            },
    };
    const input = { tenantId: "tnt_1", accountId: "acc_1", orders: refs.map(order) };
    expect(await readOrderPostage(db as never, input)).toEqual([599, 100, 599, null, "none"]);
  });
});
