import type { EnqueueNotificationInput } from "@chase-sets/outbound-messaging";
import { describe, expect, it, vi } from "vitest";
import { buildWaitlistTransactionalEmailProjectionHandlers } from "./transactional-email-projector";

async function projectWaitlistEventToTransactionalEmail(
  db: Parameters<typeof buildWaitlistTransactionalEmailProjectionHandlers>[0],
  outbox: Parameters<typeof buildWaitlistTransactionalEmailProjectionHandlers>[1],
  event: never,
) {
  const handlers = buildWaitlistTransactionalEmailProjectionHandlers(db, outbox, "https://public.example.test");
  await handlers[(event as { type: string }).type]?.(event);
}

const KEY = "ab".repeat(32);

/**
 * Answers the reads before an email: whether its fact was withheld before, our postal address, the address's
 * choice, and the invited signup.
 */
function mailDb({
  postalAddress = "1 Example Street, Testville" as string | null,
  stopped = false,
  signup = undefined as Record<string, unknown> | undefined,
} = {}) {
  const withheld = new Map<unknown, unknown>();
  return {
    withheld,
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql.startsWith("SELECT reason")) {
        return { rows: withheld.has(values[0]) ? [{ reason: withheld.get(values[0]) }] : [] };
      }
      if (sql.startsWith("INSERT INTO public_presence_waitlist_email_withheld")) {
        withheld.set(values[0], values[1]);
        return { rows: [] };
      }
      if (sql.includes("platform_policy_documents")) return { rows: [{ postal_address: postalAddress }] };
      if (sql.includes("email_choices")) return { rows: [{ link_key: KEY, stopped }] };
      return { rows: signup ? [signup] : [] };
    }),
  };
}

describe("waitlist transactional email projector", () => {
  it.each([
    ["the address stopped them", { stopped: true }, 0, "stopped"],
    ["no postal address is set", { postalAddress: null }, 1, "no-postal-address"],
  ])("queues no news and no invitation, then or in a replay, when %s", async (_, answers, warnings, reason) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const signup = { role: "buy", games: [], has_store_link: false, inventory_size: null };
    try {
      for (const event of [
        { type: "public-presence.waitlist-signup.recorded", data: { signupId: "wls_test", email: "c@example.com" } },
        {
          type: "public-presence.waitlist-signup.admitted",
          data: { signupId: "wls_test", email: "c@example.com", waveNumber: 1 },
        },
        {
          type: "identity.account.founders-window-opened",
          streamId: "identity.account-acc_1",
          data: {
            betaAccessStartedAt: "2026-07-31T00:00:00.000Z",
            foundersWindowEndsAt: "2026-09-29T00:00:00.000Z",
            recipientEmail: "c@example.com",
          },
        },
      ]) {
        warn.mockClear();
        const outbox = { enqueueNotification: vi.fn(async () => undefined) };
        const db = mailDb({ ...answers, signup });
        await projectWaitlistEventToTransactionalEmail(db as never, outbox, transportEvent(event) as never);
        expect(outbox.enqueueNotification).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(warnings);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("c@example.com");
        expect([...db.withheld]).toEqual([["evt_default", reason]]);

        // The address is set and the person gets these emails again before the same fact is applied once more.
        const later = mailDb({ signup });
        later.withheld.set("evt_default", reason);
        await projectWaitlistEventToTransactionalEmail(later as never, outbox, transportEvent(event) as never);
        expect(outbox.enqueueNotification).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(warnings);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("enqueues four replay-stable scheduled deliveries for a recorded signup", async () => {
    const enqueued: EnqueueNotificationInput[] = [];
    const outbox = { enqueueNotification: vi.fn(async (input: EnqueueNotificationInput) => void enqueued.push(input)) };
    const db = mailDb();
    const event = transportEvent({
      id: "evt_1",
      type: "public-presence.waitlist-signup.recorded",
      globalPosition: "1",
      streamId: "public-presence.waitlist-signup-wls_test",
      data: { signupId: "wls_test", email: "collector@example.com", recordedAt: "2026-07-12T12:00:00.000Z" },
    });

    await projectWaitlistEventToTransactionalEmail(db as never, outbox, event as never);
    await projectWaitlistEventToTransactionalEmail(db as never, outbox, event as never);

    expect(outbox.enqueueNotification).toHaveBeenCalledTimes(8);
    expect(enqueued.slice(0, 4).map((entry) => entry.message.idempotencyKey)).toEqual(
      enqueued.slice(4).map((entry) => entry.message.idempotencyKey),
    );
    expect(enqueued.slice(0, 4).map((entry) => entry.availableAt)).toEqual([
      "2026-07-12T12:00:00.000Z",
      "2026-07-15T12:00:00.000Z",
      "2026-07-19T12:00:00.000Z",
      "2026-07-26T12:00:00.000Z",
    ]);
    expect(enqueued[0]?.source).toMatchObject({
      sourceEventId: "evt_1",
      sourceGlobalPosition: "1",
      projectionName: "public-presence-waitlist-transactional-email-projection",
    });
  });

  it("enqueues admission from the founders-window grant with the recipient account and missing-fields ask", async () => {
    const outbox = { enqueueNotification: vi.fn(async () => undefined) };
    const db = mailDb({ signup: { role: "sell", games: [], has_store_link: false, inventory_size: null } });

    await projectWaitlistEventToTransactionalEmail(
      db as never,
      outbox,
      transportEvent({
        id: "evt_grant",
        type: "identity.account.founders-window-opened",
        globalPosition: "22",
        streamId: "identity.account-acc_seller",
        data: {
          betaAccessStartedAt: "2026-07-31T12:00:00.000Z",
          foundersWindowEndsAt: "2026-09-29T12:00:00.000Z",
          recipientEmail: "seller@example.com",
        },
      }) as never,
    );

    expect(db.query).toHaveBeenCalledTimes(4);
    expect(outbox.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        availableAt: "2026-07-31T12:00:00.000Z",
        message: expect.objectContaining({
          recipientAccountId: "acc_seller",
          messageType: "public-presence.waitlist-nurture.wave-admitted",
          templateData: expect.objectContaining({
            missingAsk: expect.stringContaining("the games you sell, your inventory-size range, and an optional"),
          }),
        }),
      }),
    );
  });

  it("sends nothing for a grant without a recipient or a signup, nor in a replay that finds the signup", async () => {
    const outbox = { enqueueNotification: vi.fn(async () => undefined) };
    // The address had stopped these emails, which nobody asked.
    const db = mailDb({ stopped: true });
    const withoutRecipient = transportEvent({
      type: "identity.account.founders-window-opened",
      streamId: "identity.account-acc_old",
      data: { betaAccessStartedAt: "2026-07-01T00:00:00.000Z", foundersWindowEndsAt: "2026-08-30T00:00:00.000Z" },
    });
    const unrelated = transportEvent({
      id: "evt_unrelated",
      type: "identity.account.founders-window-opened",
      streamId: "identity.account-acc_other",
      data: {
        betaAccessStartedAt: "2026-07-31T00:00:00.000Z",
        foundersWindowEndsAt: "2026-09-29T00:00:00.000Z",
        recipientEmail: "other@example.com",
      },
    });

    await projectWaitlistEventToTransactionalEmail(db as never, outbox, withoutRecipient as never);
    expect(db.query).not.toHaveBeenCalled();
    await projectWaitlistEventToTransactionalEmail(db as never, outbox, unrelated as never);
    expect([...db.withheld]).toEqual([["evt_unrelated", "no-signup"]]);

    const later = mailDb({ signup: { role: "buy", games: [], has_store_link: false, inventory_size: null } });
    later.withheld.set("evt_unrelated", "no-signup");
    await projectWaitlistEventToTransactionalEmail(later as never, outbox, unrelated as never);
    expect(outbox.enqueueNotification).not.toHaveBeenCalled();
  });

  it("does not schedule again for duplicate signup updates", async () => {
    const outbox = { enqueueNotification: vi.fn(async () => undefined) };
    await projectWaitlistEventToTransactionalEmail(
      { query: vi.fn() } as never,
      outbox,
      transportEvent({ type: "public-presence.waitlist-signup.updated" }) as never,
    );
    expect(outbox.enqueueNotification).not.toHaveBeenCalled();
  });

  it("issues one idempotent beta invitation from the admission event", async () => {
    let enqueued: EnqueueNotificationInput | null = null;
    const outbox = { enqueueNotification: vi.fn(async (input: EnqueueNotificationInput) => void (enqueued = input)) };
    const db = mailDb();
    await projectWaitlistEventToTransactionalEmail(
      db as never,
      outbox,
      transportEvent({
        id: "evt_admitted",
        type: "public-presence.waitlist-signup.admitted",
        globalPosition: "3",
        trace: { traceId: "req_admitted" },
        timing: { occurredAt: "2026-07-31T00:00:00.000Z", recordedAt: "2026-07-31T00:00:01.000Z" },
        data: { signupId: "wls_test", email: "collector@example.com", waveNumber: 1, invitationId: "wvi_1_test" },
      }) as never,
    );
    expect(enqueued).toEqual(
      expect.objectContaining({
        message: expect.objectContaining({ idempotencyKey: "public-presence:beta-invitation:wls_test" }),
        source: expect.objectContaining({ sourceEventId: "evt_admitted" }),
      }),
    );
  });
});

function transportEvent(overrides: Record<string, unknown>) {
  return {
    id: "evt_default",
    type: "ignored",
    streamId: "public-presence.waitlist-signup-wls_test",
    streamVersion: 1,
    globalPosition: "1",
    tenantId: "tenant_test",
    audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
    trace: { traceId: "req_1" },
    timing: { occurredAt: "2026-07-12T12:00:00.000Z", recordedAt: "2026-07-12T12:00:01.000Z" },
    metadata: {},
    data: {},
    ...overrides,
  };
}
