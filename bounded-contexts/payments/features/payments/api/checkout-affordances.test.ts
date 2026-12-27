import { describe, expect, it } from "vitest";
import { EVENT_STORE_MAX_PAYLOAD_BYTES } from "@chase-sets/event-core-postgres";
import { checkoutAffordancePayloads } from "./checkout-affordances";

const publishedAt = "2026-11-01T00:00:00.000Z";
const method = (id: string, readiness: "ready" | "removed" = "ready", label = "Visa ending in 4242") => ({
  instrumentId: `sci_${id}`,
  paymentMethodCategory: "card",
  instrumentRiskClusterKey: `instrument:${"a".repeat(64)}`,
  displayLabel: label,
  confirmationExperience: "off-session-token",
  readiness,
  checkoutEligible: readiness === "ready",
  isDefault: false,
  removedAt: readiness === "removed" ? publishedAt : null,
  createdAt: publishedAt,
  updatedAt: publishedAt,
});
const many = (count: number, prefix: string, readiness: "ready" | "removed" = "ready", label?: string) =>
  Array.from({ length: count }, (_, index) => method(`${prefix}_${String(index).padStart(4, "0")}`, readiness, label));
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const publish = (methods: readonly ReturnType<typeof method>[]) =>
  checkoutAffordancePayloads("acc_SYNTHETIC", methods, publishedAt);
const ids = (methods: readonly ReturnType<typeof method>[]) => methods.map((entry) => entry.instrumentId);

/** A list whose single payload is exactly `size` bytes. */
function listOfBytes(size: number) {
  const methods = [...many(20, "active"), ...many(60, "removed", "removed"), method("last", "removed", "")];
  const missing = size - bytes(publish(methods)[0]);
  return [...methods.slice(0, -1), method("last", "removed", "x".repeat(missing))];
}

describe("checkout affordance payloads", () => {
  it("publishes a list that fits, up to the last byte, as the one payload it always was", () => {
    for (const methods of [[], many(3, "active"), listOfBytes(EVENT_STORE_MAX_PAYLOAD_BYTES)])
      expect(publish(methods)).toEqual([
        { accountId: "acc_SYNTHETIC", savedCheckoutInstruments: methods, publishedAt },
      ]);
    expect(bytes(publish(listOfBytes(EVENT_STORE_MAX_PAYLOAD_BYTES))[0])).toBe(EVENT_STORE_MAX_PAYLOAD_BYTES);
  });

  it("splits a list one byte over the limit", () => {
    const methods = listOfBytes(EVENT_STORE_MAX_PAYLOAD_BYTES + 1);
    expect(publish(methods)).toHaveLength(2);
  });

  it.each([
    ["mostly removed methods", [...many(30, "active"), ...many(200, "removed", "removed")]],
    ["only removed methods", many(400, "removed", "removed")],
    ["only active methods", many(400, "active")],
    ["labels of several bytes a character", many(300, "active", "ready", "\u30ab\u30fc\u30c9".repeat(8))],
    ["one method that nearly fills an event", [...many(200, "active"), method("large", "removed", "x".repeat(60_000))]],
  ])("keeps every payload within the limit and publishes each method: %s", (_name, methods) => {
    const payloads = publish(methods);
    expect(payloads.length).toBeGreaterThan(1);
    for (const payload of payloads) expect(bytes(payload)).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);

    const lists = payloads.map((payload) => ids(payload.savedCheckoutInstruments));
    const inEvery = lists[0].filter((id) => lists.every((list) => list.includes(id)));
    // The kept methods lead every payload in the given order, and none of them is removed.
    for (const list of lists) expect(list.slice(0, inEvery.length)).toEqual(inEvery);
    expect(methods.filter((entry) => inEvery.includes(entry.instrumentId) && entry.readiness === "removed")).toEqual(
      [],
    );
    // Every other method is published exactly once.
    const others = lists.flatMap((list) => list.slice(inEvery.length));
    expect(new Set(others).size).toBe(others.length);
    expect([...inEvery, ...others].sort()).toEqual(ids(methods).sort());
  });

  it("keeps every active method when they take no more than 48 KiB, the default one first", () => {
    const active = [{ ...method("default"), isDefault: true }, ...many(30, "active")];
    for (const payload of publish([...active, ...many(200, "removed", "removed")]))
      expect(payload.savedCheckoutInstruments.slice(0, active.length)).toEqual(active);
  });

  it("leaves a method that is over the limit by itself to the event store's refusal", () => {
    const methods = [...many(3, "active"), method("huge", "removed", "x".repeat(EVENT_STORE_MAX_PAYLOAD_BYTES))];
    expect(publish(methods).filter((payload) => bytes(payload) > EVENT_STORE_MAX_PAYLOAD_BYTES)).toHaveLength(1);
  });
});
