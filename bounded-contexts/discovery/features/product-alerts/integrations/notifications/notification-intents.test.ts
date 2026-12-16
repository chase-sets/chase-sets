import { expect, it } from "vitest";
import { links } from "@chase-sets/discovery/integration/link-intents";
import { loadLinkIntentContexts } from "@chase-sets/platform-runtime/link-intent-test-support";
import { composeLinkIntents, parseCanonicalLink } from "@chase-sets/platform-runtime/link-intents";
import { mapProductAlertMatchToNotification } from "./notification-intents";

const catalog = composeLinkIntents(loadLinkIntentContexts());

it.each(["listing", "offer"] as const)("opens the watched product for a matching %s", (marketSide) => {
  const message = mapProductAlertMatchToNotification({
    marketSide,
    accountId: "account-1",
    alertId: "alert-1",
    activityId: "activity-1",
    catalogItemId: "item-1",
    itemTitle: "item",
    productSummary: null,
    priceAmount: "1",
    priceCurrencyCode: "USD",
    correlationId: "trace-1",
  });
  expect(message.actionHref).toBe(`/items/item-1${marketSide === "offer" ? "?market=sell" : ""}`);
  expect(parseCanonicalLink(catalog, `https://marketplace.chasesets.com${message.actionHref}`)).toMatchObject({
    kind: "intent",
    intent: { id: "discovery.item-detail" },
    parameters: { path: { id: "item-1" } },
  });
});

it("link-intent-public-consumer-boundary typed owner fixtures", () => {
  expect(links("item-detail", { path: { id: "item-1" }, query: { market: "sell" } }).href).toBe(
    "/items/item-1?market=sell",
  );
  if (false) {
    // @ts-expect-error Route identities are owner-closed.
    links("missing-route", { path: {} });
    // @ts-expect-error Required path keys are owner-closed.
    links("item-detail", { path: {} });
    // @ts-expect-error Query keys and enum values are owner-closed.
    links("item-detail", { path: { id: "item-1" }, query: { market: "other" } });
    // @ts-expect-error An extra path key is not accepted.
    links("item-detail", { path: { id: "item-1", other: "value" } });
  }
});
