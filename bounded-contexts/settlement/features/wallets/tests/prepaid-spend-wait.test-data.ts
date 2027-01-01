import type { PrepaidSpendWaitPort } from "../api/prepaid-spend-wait";

/** For a test that is not about the wait: added money can be spent at once. */
export const noPrepaidSpendWait: PrepaidSpendWaitPort = {
  spendableAt: async ({ fundings }) =>
    new Map(fundings.map(({ fundingId }) => [fundingId, "1970-01-01T00:00:00.000Z"])),
};
