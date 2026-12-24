import { describe, expect, it } from "vitest";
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

  it("answers in the order asked and leaves out an order with no label of its own or shared", async () => {
    const [first, second, alone] = ["A-1", "A-2", "A-3"].map((ref) =>
      channelFulfillmentRecordId({ ...order(ref), accountId: "acc_1" }),
    );
    const db = {
      query: async () => ({
        rows: [
          { lead: first, orders: [first, second], cents: 501 },
          { lead: alone, orders: null, cents: 78 },
        ],
      }),
    };
    const input = { tenantId: "tnt_1", accountId: "acc_1", orders: ["A-3", "A-9", "A-2", "A-1"].map(order) };
    expect(await readOrderPostage(db as never, input)).toEqual([78, null, 250, 251]);
  });
});
