import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { describe, expect, it } from "vitest";
import { createAccountCreatedAtReader } from "./account-created-at";

const context = { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never } } as never;

describe("when an account was created", () => {
  it("bounded-contexts/identity/features/accounts/read-model/account-created-at.ts reads the first event, whatever came since", async () => {
    const { eventStore } = createInMemoryEventStore();
    const append = (expectedVersion: number, eventType: string) =>
      eventStore.appendToStream({
        streamId: "identity.account-acc_one",
        expectedVersion,
        events: [{ eventType, payload: {} }],
        context,
      });
    await append(0, "identity.account.created");
    await append(1, "identity.account.profile-updated");
    const [created] = await eventStore.readStream({ streamId: "identity.account-acc_one", limit: 1 });

    expect(created!.recordedAt).toBeTruthy();
    expect(await createAccountCreatedAtReader(eventStore)("acc_one")).toBe(created!.recordedAt);
  });

  it("is unknown for an account Identity has no history of", async () => {
    expect(await createAccountCreatedAtReader(createInMemoryEventStore().eventStore)("acc_none")).toBeNull();
  });
});
