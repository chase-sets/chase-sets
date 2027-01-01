// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { normalizeReferralCode, stableWaitlistSignupId } from "../domain/common";
import { createWaitlistRuntime } from "./runtime";

const context: EventStoreContext = {
  tenantId: "tnt_test" as TenantId,
  audit: { performedByUserId: "usr_test" as UserId, forAccountId: "acc_test" as AccountId },
};
const SIGNUP_STREAM = "public-presence.waitlist-signup-";

/** Two addresses the earlier id rule gives one id. */
const FIRST = "ar@example.com";
const SECOND = "c0@example.com";

function runtime(eventStore: EventStore) {
  return createWaitlistRuntime({
    eventStore,
    checkpointStore: {} as never,
    db: { query: vi.fn(async () => ({ rows: [] })) },
    policies: {} as never,
    publicOrigin: "https://public.example.test",
    inTransaction: () => Promise.reject(new Error("no choice is made here")),
  });
}

function signup(email: string, role = "sell") {
  return {
    email,
    role,
    interests: ["low-sales-fees"],
    games: ["pokemon"],
    source: {
      pagePath: "/",
      referrer: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
    },
  };
}

/** A signup as it was recorded before addresses were reserved. */
async function earlierSignup(eventStore: EventStore, email: string) {
  const { signupId: _, ...written } = await (async () => {
    const memory = createInMemoryEventStore();
    const result = await runtime(memory.eventStore).submitWaitlistSignup(signup(email), context);
    const events = memory.allEvents.filter((event) => event.streamId === `${SIGNUP_STREAM}${result.signupId}`);
    return { signupId: result.signupId, events };
  })();
  const signupId = stableWaitlistSignupId(email);
  await eventStore.appendToStream({
    streamId: `${SIGNUP_STREAM}${signupId}`,
    expectedVersion: "no_stream",
    context,
    events: written.events.map((event) => ({ eventType: event.eventType, payload: event.payload })),
  });
  return signupId;
}

describe("one signup per address", () => {
  it("gives two addresses two signups when the earlier id rule gives them one", async () => {
    expect(stableWaitlistSignupId(FIRST)).toBe(stableWaitlistSignupId(SECOND));
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);

    const first = await services.submitWaitlistSignup(signup(FIRST), context);
    const second = await services.submitWaitlistSignup(signup(SECOND, "buy"), context);

    expect(second.signupId).not.toBe(first.signupId);
    expect(normalizeReferralCode(second.signupId)).toBe(second.signupId);
    const people = memory.allEvents
      .filter((event) => event.eventType.startsWith("public-presence.waitlist-signup."))
      .map((event) => [event.eventType, event.payload.signupId, event.payload.email]);
    expect(people).toEqual([
      ["public-presence.waitlist-signup.recorded", first.signupId, FIRST],
      ["public-presence.waitlist-signup.recorded", second.signupId, SECOND],
    ]);
    // Each finds its own again, however the address is written.
    expect((await services.submitWaitlistSignup(signup(" AR@Example.com "), context)).signupId).toBe(first.signupId);
    expect((await services.submitWaitlistSignup(signup(SECOND), context)).signupId).toBe(second.signupId);
  });

  it("finds a signup recorded before addresses were reserved, and leaves it to its own address", async () => {
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);
    const earlier = await earlierSignup(memory.eventStore, FIRST);
    const before = memory.allEvents.length;

    const again = await services.submitWaitlistSignup(signup(FIRST), context);
    expect(again.signupId).toBe(earlier);
    expect(memory.allEvents).toHaveLength(before);

    const other = await services.submitWaitlistSignup(signup(SECOND), context);
    expect(other.signupId).not.toBe(earlier);
    expect((await services.submitWaitlistSignup(signup(SECOND), context)).signupId).toBe(other.signupId);
  });

  it("makes one signup of an address that joins twice at once", async () => {
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);
    await services.submitWaitlistSignup(signup(FIRST), context);

    const results = await Promise.all([1, 2, 3].map(() => services.submitWaitlistSignup(signup(SECOND), context)));

    expect(new Set(results.map((result) => result.signupId)).size).toBe(1);
    expect(results.filter((result) => result.answersKey !== null)).toHaveLength(1);
    expect(
      memory.allEvents.filter(
        (event) => event.eventType === "public-presence.waitlist-signup.recorded" && event.payload.email === SECOND,
      ),
    ).toHaveLength(1);
  });

  it("changes nothing when an address joins again, and never turns product updates on", async () => {
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);
    const first = await services.submitWaitlistSignup(signup(FIRST, "sell"), context);
    const before = memory.allEvents.length;

    const again = await services.submitWaitlistSignup(
      { ...signup(FIRST, "buy"), games: [], marketingConsent: true },
      context,
    );

    expect(again).toEqual({ signupId: first.signupId, version: first.version, answersKey: null });
    expect(memory.allEvents).toHaveLength(before);
  });

  it("still turns product updates off when an address joins again without them, and off they stay", async () => {
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);
    const wanted = { ...signup(FIRST, "sell"), marketingConsent: true };
    await services.submitWaitlistSignup(wanted, context);
    const recorded = memory.allEvents.find(
      (event) => event.eventType === "public-presence.waitlist-signup.recorded",
    )!.payload;
    const before = memory.allEvents.length;

    await services.submitWaitlistSignup({ ...signup(FIRST, "buy"), games: [] }, context);

    expect(memory.allEvents).toHaveLength(before + 1);
    const { eventType, payload } = memory.allEvents.at(-1)!;
    expect(eventType).toBe("public-presence.waitlist-signup.updated");
    expect(payload).toEqual({
      signupId: recorded.signupId,
      email: FIRST,
      role: "sell",
      interests: recorded.interests,
      emailConsentAcceptedAt: recorded.emailConsentAcceptedAt,
      marketingConsentAcceptedAt: null,
      source: recorded.source,
      cohortQuality: recorded.cohortQuality,
      updatedAt: expect.any(String),
    });

    await services.submitWaitlistSignup(wanted, context);
    expect(memory.allEvents).toHaveLength(before + 1);
  });
});

describe("the answers key", () => {
  const refusal = "These answers could not be matched to your signup.";

  it("lets only the browser that joined change what the signup says", async () => {
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);
    const mine = await services.submitWaitlistSignup(signup(FIRST), context);
    const theirs = await services.submitWaitlistSignup(signup("other@example.com"), context);
    const save = (signupId: string, answersKey: string | null) =>
      services.provideWaitlistCohortQuality({ signupId, answersKey, games: ["one-piece-card-game"] }, context);
    const before = memory.allEvents.length;

    // One answer for a missing key, another signup's key and an id nobody has.
    await expect(save(mine.signupId, null)).rejects.toThrow(refusal);
    await expect(save(mine.signupId, "")).rejects.toThrow(refusal);
    await expect(save(mine.signupId, theirs.answersKey)).rejects.toThrow(refusal);
    await expect(save("wls_nobody", mine.answersKey)).rejects.toThrow(refusal);
    expect(memory.allEvents).toHaveLength(before);

    await expect(save(mine.signupId, mine.answersKey)).resolves.toMatchObject({ signupId: mine.signupId });
    expect(memory.allEvents).toHaveLength(before + 1);
  });

  it("is refused for a signup recorded before there were keys", async () => {
    const memory = createInMemoryEventStore();
    const services = runtime(memory.eventStore);
    const signupId = await earlierSignup(memory.eventStore, FIRST);
    await expect(
      services.provideWaitlistCohortQuality({ signupId, answersKey: null, games: ["pokemon"] }, context),
    ).rejects.toThrow(refusal);
  });

  it("is never stored, and neither is the address in a stream's name", async () => {
    const memory = createInMemoryEventStore();
    const { answersKey } = await runtime(memory.eventStore).submitWaitlistSignup(signup(FIRST), context);
    expect(answersKey).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const stored = JSON.stringify(memory.allEvents);
    expect(stored).not.toContain(answersKey);
    expect(memory.allEvents.map((event) => event.streamId).join()).not.toContain("example.com");
  });
});
