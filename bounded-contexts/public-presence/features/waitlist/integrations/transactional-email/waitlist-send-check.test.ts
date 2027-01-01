import type { ClaimedNotificationDelivery } from "@chase-sets/outbound-messaging";
import { describe, expect, it, vi } from "vitest";
import { createWaitlistSendCheck } from "./waitlist-send-check";

const AT = "2027-01-02T00:00:00.000Z";
const claim = { claimOwnerId: "worker_1", now: () => new Date(AT) };
const valid_until = "2027-01-02T00:00:00.001Z";
const OLD = "1 Old Street";

function delivery(templateId: string): ClaimedNotificationDelivery {
  const channel = {
    channel: "email" as const,
    to: [{ email: "c@example.com" }],
    subject: "News",
    templateId,
    templateVersion: 1,
    templateData: { headline: "Hi", postalAddress: OLD },
  };
  return {
    outboxId: "1",
    deliveryId: "delivery_1",
    channel: channel as never,
    message: { templateId, templateData: channel.templateData, channels: [channel] } as never,
    source: {} as never,
    status: "sending",
    attemptCount: 2,
    maxAttempts: 5,
    createdAt: AT,
    updatedAt: AT,
    nextAttemptAt: AT,
    lastError: null,
  };
}

const check = (rows: readonly unknown[], templateId = "waitlist_beta_invitation") => {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows }));
  const asked = createWaitlistSendCheck({ query } as never).checkNotificationSend(delivery(templateId), claim);
  return { query, asked };
};

describe("the last word on a waitlist email", () => {
  it("asks for the claim it was given and sends with the postal address of now", async () => {
    const { query, asked } = check([{ known: true, stopped: false, valid_until, postal_address: "2 New Street" }]);
    const sent = delivery("waitlist_beta_invitation");
    const templateData = { headline: "Hi", postalAddress: "2 New Street" };
    await expect(asked).resolves.toEqual({
      send: { ...sent, message: { ...sent.message, templateData }, channel: { ...sent.channel, templateData } },
    });
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]![1]).toEqual(["delivery_1", "worker_1", 2, "public-presence.waitlist-emails"]);
  });

  it.each([
    [
      "no address has its link",
      { known: false, stopped: false, valid_until, postal_address: OLD },
      "waitlist-emails-no-link",
    ],
    [
      "its address stopped",
      { known: true, stopped: true, valid_until, postal_address: OLD },
      "waitlist-emails-stopped",
    ],
    [
      "no postal address is set",
      { known: true, stopped: false, valid_until, postal_address: null },
      "waitlist-emails-no-postal-address",
    ],
  ])("ends an email when %s", async (_, row, suppressedBy) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(check([row]).asked).resolves.toEqual({ suppressedBy });
    expect(warn).toHaveBeenCalledTimes(row.postal_address ? 0 : 1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("c@example.com");
    warn.mockRestore();
  });

  it("leaves an email whose claim is gone", async () => {
    await expect(check([]).asked).resolves.toEqual({ claimLost: true });
  });

  it.each([
    ["may go", { stopped: false, postal_address: OLD }],
    ["was stopped", { stopped: true, postal_address: null }],
  ])("leaves an email that %s when the answer arrives as its claim or the policy runs out", async (_, row) => {
    await expect(check([{ known: true, valid_until: new Date(AT), ...row }]).asked).resolves.toEqual({
      claimLost: true,
    });
  });

  it("asks nothing about any other message", async () => {
    const { query, asked } = check([], "order_confirmed");
    await expect(asked).resolves.toEqual({ send: delivery("order_confirmed") });
    expect(query).not.toHaveBeenCalled();
  });
});
