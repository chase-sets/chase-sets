// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { waitlistEmailsStreamId } from "../domain/email-choice";
import { BETA_WAVE_LAUNCH_POLICY_VALUE } from "../domain/wave-policy";
import { createWaitlistRuntime } from "./runtime";

const context: EventStoreContext = {
  tenantId: "tnt_test" as TenantId,
  audit: { performedByUserId: "usr_test" as UserId, forAccountId: "acc_test" as AccountId },
};
const EMAIL = "collector@example.com";
const KEY = "ab".repeat(32);

/** One stored choice behind the statements the runtime sends; waitlist-email-choice.db.test.ts runs the real ones. */
function fixture() {
  const row = { email: EMAIL, link_key: KEY, stopped: false, version: 0 };
  const sent: string[] = [];
  let failing = false;
  const db = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      sent.push(sql);
      if (sql.startsWith("SELECT email")) return { rows: values[0] === row.link_key ? [{ ...row }] : [] };
      if (failing) throw new Error("the database is away");
      if (sql.startsWith("UPDATE public_presence_waitlist_email_choices") && row.version <= Number(values[3])) {
        row.stopped = values[1] === false;
        row.version = Number(values[3]);
      }
      return { rows: [] };
    },
  };
  const memory = createInMemoryEventStore();
  let within = Promise.resolve();
  const services = createWaitlistRuntime({
    eventStore: memory.eventStore,
    checkpointStore: {} as never,
    db: db as never,
    policies: {} as never,
    publicOrigin: "https://public.example.test",
    // The row's lock lets one through at a time.
    inTransaction: (work) => {
      const done = within.then(() => work({ db: db as never, eventStore: memory.eventStore }));
      within = done.then(
        () => undefined,
        () => undefined,
      );
      return done;
    },
    now: () => new Date("2027-01-02T00:00:00.000Z"),
  });
  return {
    row,
    sent,
    events: () => memory.allEvents.map(({ streamId, eventType, payload }) => ({ streamId, eventType, payload })),
    set: (wanted: boolean, linkKey = KEY) => services.setWaitlistEmails({ linkKey, wanted }, context),
    fail: (value: boolean) => void (failing = value),
  };
}

describe("the choice to get waitlist emails", () => {
  it("records each change once, in a stream that is not the signup's and names no address", async () => {
    const choice = fixture();
    await choice.set(true);
    expect(choice.events()).toEqual([]);

    await choice.set(false);
    await choice.set(false);
    expect(choice.row).toMatchObject({ stopped: true, version: 1 });
    await choice.set(true);
    await choice.set(true);
    expect(choice.row).toMatchObject({ stopped: false, version: 2 });

    const streamId = waitlistEmailsStreamId(" Collector@Example.com ");
    expect(streamId).toMatch(/^public-presence\.waitlist-emails-[0-9a-f]{64}$/);
    expect(choice.events()).toEqual([
      {
        streamId,
        eventType: "public-presence.waitlist-emails.stopped",
        payload: { stoppedAt: "2027-01-02T00:00:00.000Z" },
      },
      {
        streamId,
        eventType: "public-presence.waitlist-emails.resumed",
        payload: { resumedAt: "2027-01-02T00:00:00.000Z" },
      },
    ]);
  });

  it("goes by its events when the row is behind them", async () => {
    const choice = fixture();
    choice.fail(true);
    await expect(choice.set(false)).rejects.toThrow("the database is away");
    expect(choice.row).toMatchObject({ stopped: false, version: 0 });

    choice.fail(false);
    await choice.set(false);
    expect(choice.row).toMatchObject({ stopped: true, version: 1 });
    expect(choice.events()).toHaveLength(1);
  });

  it("refuses a key nobody has like a text that is no key", async () => {
    const choice = fixture();
    await expect(choice.set(false, "cd".repeat(32))).resolves.toBe(false);
    await expect(choice.set(false, KEY.slice(1))).resolves.toBe(false);
    await expect(choice.set(false, EMAIL)).resolves.toBe(false);
    expect(choice.events()).toEqual([]);
    expect(choice.sent).toHaveLength(1);
  });

  it("settles two presses at once as one", async () => {
    const choice = fixture();
    await expect(Promise.all([choice.set(false), choice.set(false), choice.set(false)])).resolves.toEqual([
      true,
      true,
      true,
    ]);
    expect(choice.events()).toHaveLength(1);
    expect(choice.row).toMatchObject({ stopped: true, version: 1 });
  });
});

describe("inviting a wave without a postal address", () => {
  it("is refused before anybody is admitted", async () => {
    const memory = createInMemoryEventStore();
    const asked: string[] = [];
    const services = createWaitlistRuntime({
      eventStore: memory.eventStore,
      checkpointStore: {} as never,
      db: {
        query: async () => ({
          rows: [{ total_signups: "0", qualified_seller_count: "0", games: {}, count: "0" }],
        }),
      } as never,
      policies: {
        resolvePolicy: async ({ policyKey }: { policyKey: string }) => {
          asked.push(policyKey);
          return policyKey === "public-presence.beta-waves"
            ? { value: BETA_WAVE_LAUNCH_POLICY_VALUE, documentId: null }
            : { value: { postalAddress: "" }, documentId: null };
        },
      } as unknown as PolicyRuntime,
      publicOrigin: "https://public.example.test",
      inTransaction: () => Promise.reject(new Error("no choice is made here")),
      now: () => new Date("2027-01-02T00:00:00.000Z"),
    });
    await expect(
      services.admitWave(
        {
          waveNumber: 2,
          checkoutFailureRatePercent: 0,
          projectionsNearRealTime: true,
          supportWithinSoloOperatorCapacity: true,
        },
        context,
      ),
    ).rejects.toThrow("Set the postal address of waitlist emails before inviting a wave.");
    expect(asked).toEqual(["public-presence.beta-waves", "public-presence.waitlist-emails"]);
    expect(memory.allEvents).toEqual([]);
  });
});
