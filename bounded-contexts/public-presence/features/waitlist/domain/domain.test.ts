import { describe, expect, it } from "vitest";
import {
  decideWaitlistSignup,
  evolveWaitlistSignup,
  initialWaitlistSignupState,
  type WaitlistSignupEvent,
  type WaitlistSignupRecordedEvent,
  type WaitlistSignupUpdatedEvent,
} from "./domain";

const source = {
  pagePath: "/",
  referrer: null,
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  utmContent: null,
  utmTerm: null,
};

function expectRecorded(event: WaitlistSignupEvent): WaitlistSignupRecordedEvent {
  if (event.type !== "public-presence.waitlist-signup.recorded") {
    throw new Error(`Expected a recorded event, got ${event.type}`);
  }
  return event;
}

function expectUpdated(event: WaitlistSignupEvent): WaitlistSignupUpdatedEvent {
  if (event.type !== "public-presence.waitlist-signup.updated") {
    throw new Error(`Expected an updated event, got ${event.type}`);
  }
  return event;
}

/** What joining again recorded before a signup's answers were kept as they were. */
const earlierUpdate: WaitlistSignupUpdatedEvent = {
  type: "public-presence.waitlist-signup.updated",
  data: {
    signupId: "wls_signup",
    email: "todd@example.com",
    role: "both",
    interests: ["bulk-listing"],
    emailConsentAcceptedAt: "2026-05-07T12:05:00.000Z",
    marketingConsentAcceptedAt: null,
    source,
    cohortQuality: {
      games: ["magic-the-gathering", "pokemon"],
      hasStoreLink: true,
      storeUrl: "https://example-store.com",
      inventorySize: "2000_plus",
    },
    updatedAt: "2026-05-07T12:05:00.000Z",
  },
};

describe("waitlist signup domain", () => {
  it("records a normalized signup with implied early-access consent", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: " TODD@EXAMPLE.COM ",
      role: "both",
      interests: ["pricing-tools", "low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    expect(events).toHaveLength(1);
    const recorded = expectRecorded(events[0]);
    expect(recorded.data.email).toBe("todd@example.com");
    expect(recorded.data.interests).toEqual(["low-sales-fees", "pricing-tools"]);
    // Early-access consent is implied by signing up, so it is always granted
    // at the recorded timestamp regardless of any optional marketing opt-in.
    expect(recorded.data.emailConsentAcceptedAt).toBe("2026-05-07T12:00:00.000Z");
    expect(recorded.data.marketingConsentAcceptedAt).toBeNull();
  });

  it("records optional marketing consent when accepted", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "todd@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: "2026-05-07T12:00:00.000Z",
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    expect(expectRecorded(events[0]).data.marketingConsentAcceptedAt).toBe("2026-05-07T12:00:00.000Z");
  });

  it("records a signup once, and never under another address", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "todd@example.com",
      role: "buy",
      interests: ["set-completion"],
      marketingConsentAcceptedAt: null,
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    for (const email of ["todd@example.com", "someone@example.com"])
      expect(() =>
        decideWaitlistSignup(state, {
          type: "RecordWaitlistSignup",
          signupId: "wls_signup",
          email,
          role: "both",
          interests: ["bulk-listing"],
          marketingConsentAcceptedAt: null,
          source,
          recordedAt: "2026-05-07T12:05:00.000Z",
        }),
      ).toThrow("already been recorded");
  });

  it("turns product updates off once and keeps everything else", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "todd@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: "2026-05-07T12:00:00.000Z",
      referredBySignupId: "wls_abc123",
      games: ["pokemon"],
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const [updated] = await decideWaitlistSignup(state, {
      type: "WithdrawWaitlistMarketingConsent",
      withdrawnAt: "2026-05-07T12:05:00.000Z",
    });
    const after = evolveWaitlistSignup(state, expectUpdated(updated));

    expect(after).toEqual({
      ...state,
      marketingConsentAcceptedAt: null,
      updatedAt: "2026-05-07T12:05:00.000Z",
    });
    expect(
      decideWaitlistSignup(after, {
        type: "WithdrawWaitlistMarketingConsent",
        withdrawnAt: "2026-05-07T12:06:00.000Z",
      }),
    ).toEqual([]);
  });

  it("requires a valid email", async () => {
    await expect(async () =>
      decideWaitlistSignup(initialWaitlistSignupState, {
        type: "RecordWaitlistSignup",
        signupId: "wls_signup",
        email: "not-an-email",
        role: "both",
        interests: ["bulk-listing"],
        marketingConsentAcceptedAt: null,
        source,
        recordedAt: "2026-05-07T12:00:00.000Z",
      }),
    ).rejects.toThrow("Enter a valid email address.");
  });

  it("requires a valid timestamp for optional marketing consent", async () => {
    await expect(async () =>
      decideWaitlistSignup(initialWaitlistSignupState, {
        type: "RecordWaitlistSignup",
        signupId: "wls_signup",
        email: "todd@example.com",
        role: "both",
        interests: ["bulk-listing"],
        marketingConsentAcceptedAt: "not-a-timestamp",
        source,
        recordedAt: "2026-05-07T12:00:00.000Z",
      }),
    ).rejects.toThrow("Marketing consent must record a timestamp.");
  });

  it("records referral attribution from a well-formed referral code", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "referred@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      referredBySignupId: "wls_abc123",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    expect(expectRecorded(events[0]).data.referredBySignupId).toBe("wls_abc123");
  });

  it("ignores a malformed referral code", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "referred@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      referredBySignupId: "not-a-referral-code",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    expect(expectRecorded(events[0]).data.referredBySignupId).toBeNull();
  });

  it("drops a self-referral", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "self@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    const [selfReferred] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "self@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      referredBySignupId: recorded.data.signupId,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    expect(expectRecorded(selfReferred).data.referredBySignupId).toBeNull();
  });

  it("keeps the referral when a recorded update is read again", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "todd@example.com",
      role: "buy",
      interests: ["set-completion"],
      marketingConsentAcceptedAt: null,
      referredBySignupId: "wls_abc123",
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const updatedState = evolveWaitlistSignup(state, earlierUpdate);
    expect(updatedState.referredBySignupId).toBe("wls_abc123");
    expect(updatedState.role).toBe("both");
  });

  it("captures cohort quality signals for a sell-intent signup", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon", "yu-gi-oh", "pokemon"],
      hasStoreLink: true,
      storeUrl: "https://example-store.com/shop",
      inventorySize: "500_to_2000",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    const recorded = expectRecorded(events[0]);
    expect(recorded.data.cohortQuality.games).toEqual(["pokemon", "yu-gi-oh"]);
    expect(recorded.data.cohortQuality.hasStoreLink).toBe(true);
    expect(recorded.data.cohortQuality.storeUrl).toBe("https://example-store.com/shop");
    expect(recorded.data.cohortQuality.inventorySize).toBe("500_to_2000");
  });

  it("drops cohort quality signals for a buy-only signup even if sent", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "buyer@example.com",
      role: "buy",
      interests: ["set-completion"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon"],
      hasStoreLink: true,
      storeUrl: "https://example-store.com/shop",
      inventorySize: "2000_plus",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    const recorded = expectRecorded(events[0]);
    expect(recorded.data.cohortQuality).toEqual({
      games: [],
      hasStoreLink: false,
      storeUrl: null,
      inventorySize: null,
    });
  });

  it("drops an unrecognized game and an unrecognized inventory-size bucket instead of rejecting the signup", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller2@example.com",
      role: "both",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon", "not-a-real-game"],
      hasStoreLink: false,
      inventorySize: "not-a-real-bucket",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    const recorded = expectRecorded(events[0]);
    expect(recorded.data.cohortQuality.games).toEqual(["pokemon"]);
    expect(recorded.data.cohortQuality.inventorySize).toBeNull();
  });

  it("drops a store URL when hasStoreLink is false, even if one is sent", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller3@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon"],
      hasStoreLink: false,
      storeUrl: "https://example-store.com/shop",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    const recorded = expectRecorded(events[0]);
    expect(recorded.data.cohortQuality.hasStoreLink).toBe(false);
    expect(recorded.data.cohortQuality.storeUrl).toBeNull();
  });

  it("drops a malformed store URL even when hasStoreLink is true", async () => {
    const events = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller4@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon"],
      hasStoreLink: true,
      storeUrl: "not a url",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });

    const recorded = expectRecorded(events[0]);
    expect(recorded.data.cohortQuality.storeUrl).toBeNull();
  });

  it("merges an individual welcome-page cohort-quality save into the recorded record", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon"],
      hasStoreLink: true,
      storeUrl: "https://example-store.com/shop",
      inventorySize: "under_100",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const events = await decideWaitlistSignup(state, {
      type: "ProvideWaitlistCohortQuality",
      games: ["pokemon", "magic-the-gathering"],
      providedAt: "2026-05-07T12:10:00.000Z",
    });

    expect(events).toHaveLength(1);
    const provided = events[0];
    if (provided.type !== "public-presence.waitlist-signup.cohort-quality-provided") {
      throw new Error(`Expected a cohort-quality-provided event, got ${provided.type}`);
    }
    expect(provided.data.signupId).toBe(recorded.data.signupId);
    // Only the saved field changes; the rest of the record is preserved.
    expect(provided.data.cohortQuality.games).toEqual(["magic-the-gathering", "pokemon"]);
    expect(provided.data.cohortQuality.hasStoreLink).toBe(true);
    expect(provided.data.cohortQuality.storeUrl).toBe("https://example-store.com/shop");
    expect(provided.data.cohortQuality.inventorySize).toBe("under_100");

    const nextState = evolveWaitlistSignup(state, provided);
    expect(nextState.cohortQuality.games).toEqual(["magic-the-gathering", "pokemon"]);
    expect(nextState.updatedAt).toBe("2026-05-07T12:10:00.000Z");
  });

  it("clears the store URL when a cohort-quality save reports no store link", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon"],
      hasStoreLink: true,
      storeUrl: "https://example-store.com/shop",
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const [provided] = await decideWaitlistSignup(state, {
      type: "ProvideWaitlistCohortQuality",
      hasStoreLink: false,
      storeUrl: null,
      providedAt: "2026-05-07T12:10:00.000Z",
    });

    if (provided.type !== "public-presence.waitlist-signup.cohort-quality-provided") {
      throw new Error(`Expected a cohort-quality-provided event, got ${provided.type}`);
    }
    expect(provided.data.cohortQuality.hasStoreLink).toBe(false);
    expect(provided.data.cohortQuality.storeUrl).toBeNull();
  });

  it("emits nothing when a repeated cohort-quality save changes no values", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      games: ["pokemon"],
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const events = await decideWaitlistSignup(state, {
      type: "ProvideWaitlistCohortQuality",
      games: ["pokemon"],
      providedAt: "2026-05-07T12:10:00.000Z",
    });

    expect(events).toHaveLength(0);
  });

  it("treats a cohort-quality save from a buy-only signup as a quiet no-op", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "buyer@example.com",
      role: "buy",
      interests: ["set-completion"],
      marketingConsentAcceptedAt: null,
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const events = await decideWaitlistSignup(state, {
      type: "ProvideWaitlistCohortQuality",
      games: ["pokemon"],
      inventorySize: "2000_plus",
      providedAt: "2026-05-07T12:10:00.000Z",
    });

    expect(events).toHaveLength(0);
  });

  it("rejects a cohort-quality save for a signup that does not exist", async () => {
    await expect(async () =>
      decideWaitlistSignup(initialWaitlistSignupState, {
        type: "ProvideWaitlistCohortQuality",
        games: ["pokemon"],
        providedAt: "2026-05-07T12:10:00.000Z",
      }),
    ).rejects.toThrow("Join the waitlist before adding wave-placement details.");
  });

  it("drops unrecognized values in a cohort-quality save instead of rejecting it", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "seller@example.com",
      role: "both",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    const [provided] = await decideWaitlistSignup(state, {
      type: "ProvideWaitlistCohortQuality",
      games: ["pokemon", "not-a-real-game"],
      inventorySize: "not-a-real-bucket",
      providedAt: "2026-05-07T12:10:00.000Z",
    });

    if (provided.type !== "public-presence.waitlist-signup.cohort-quality-provided") {
      throw new Error(`Expected a cohort-quality-provided event, got ${provided.type}`);
    }
    expect(provided.data.cohortQuality.games).toEqual(["pokemon"]);
    expect(provided.data.cohortQuality.inventorySize).toBeNull();
  });

  it("takes the seller's answers from a recorded update", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "todd@example.com",
      role: "sell",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      games: ["pokemon"],
      inventorySize: "under_100",
      source,
      recordedAt: "2026-05-07T12:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);

    expect(evolveWaitlistSignup(state, earlierUpdate).cohortQuality).toEqual(earlierUpdate.data.cohortQuality);
  });

  it("records beta admission once and makes an identical retry a no-op", async () => {
    const [recorded] = await decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "wave@example.com",
      role: "buy",
      interests: ["set-completion"],
      marketingConsentAcceptedAt: null,
      source,
      recordedAt: "2026-07-01T00:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded);
    const [admitted] = await decideWaitlistSignup(state, {
      type: "AdmitWaitlistSignup",
      waveNumber: 1,
      invitationId: "wvi_1_wave",
      admittedAt: "2026-07-31T00:00:00.000Z",
    });
    expect(admitted.type).toBe("public-presence.waitlist-signup.admitted");
    const admittedState = evolveWaitlistSignup(state, admitted);
    expect(
      decideWaitlistSignup(admittedState, {
        type: "AdmitWaitlistSignup",
        waveNumber: 1,
        invitationId: "wvi_1_wave",
        admittedAt: "2026-07-31T00:01:00.000Z",
      }),
    ).toEqual([]);
    expect(() =>
      decideWaitlistSignup(admittedState, {
        type: "AdmitWaitlistSignup",
        waveNumber: 2,
        invitationId: "wvi_2_wave",
        admittedAt: "2026-08-07T00:00:00.000Z",
      }),
    ).toThrow("already been admitted");
  });

  it("never admits a release check's own signup", () => {
    const [recorded] = decideWaitlistSignup(initialWaitlistSignupState, {
      type: "RecordWaitlistSignup",
      signupId: "wls_signup",
      email: "ops+smoke-production-1-1@chasesets.com",
      role: "both",
      interests: ["low-sales-fees"],
      marketingConsentAcceptedAt: null,
      source: {
        pagePath: "/",
        referrer: null,
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmContent: null,
        utmTerm: null,
      },
      recordedAt: "2026-07-01T00:00:00.000Z",
    });
    const state = evolveWaitlistSignup(initialWaitlistSignupState, recorded!);

    expect(() =>
      decideWaitlistSignup(state, {
        type: "AdmitWaitlistSignup",
        waveNumber: 1,
        invitationId: "wvi_1_check",
        admittedAt: "2026-07-31T00:00:00.000Z",
      }),
    ).toThrow("release check");
  });
});
