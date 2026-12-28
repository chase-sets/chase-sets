import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createIdentityClosedAccountsReader } from "./closed-accounts";

describe("which accounts are closed", () => {
  it("is read one page at a time, in account order after the last one", async () => {
    const query = vi.fn(async () => ({ rows: [{ account_id: "acc_b" }, { account_id: "acc_c" }] }));
    const reader = createIdentityClosedAccountsReader({ query } as unknown as PgQueryable);

    expect(await reader.listClosedAccountIds({ after: null, limit: 2 })).toEqual(["acc_b", "acc_c"]);
    await reader.listClosedAccountIds({ after: "acc_c", limit: 2 });
    expect(query).toHaveBeenNthCalledWith(1, expect.stringMatching(/ORDER BY account_id\s+LIMIT \$2/), ["", 2]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining("account_id > $1"), ["acc_c", 2]);
  });
});
