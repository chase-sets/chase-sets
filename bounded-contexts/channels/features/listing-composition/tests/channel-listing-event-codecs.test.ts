import { describe, expect, it } from "vitest";
import {
  evolveChannelPublicationConfiguration,
  initialChannelPublicationConfigurationState,
} from "../domain/configuration";
import {
  assertChannelPublicationSettingsPayload,
  channelListingEventCodec,
  channelListingReconciliationEventCodec,
  channelPublicationConfigurationEventCodec,
} from "../domain/codecs";
import { defaultShippedMessageTemplate } from "../domain/shipped-message";

describe("a listing the seller already had on a channel", () => {
  const row = {
    connectionId: "connection-1",
    channelListingId: "cl_1",
    listingId: "listing-1",
    inventoryItemId: "item-1",
    externalListingId: 'tcgplayer:v1:["product:123","Near Mint Foil"]',
    externalOfferId: null,
  };
  const offer = { ...row, bindingId: "binding-1", externalOfferId: "900", variation: "a".repeat(64) };
  const types = ["channels.channel-listing.existing-managed", "channels.channel-listing.existing-ended"] as const;

  it.each(types)("round-trips %s with and without a separate offer", (type) => {
    for (const data of [row, offer])
      expect(channelListingEventCodec.decode(channelListingEventCodec.encode({ type, data }))).toEqual({ type, data });
  });

  it.each(types)("refuses %s that is neither shape", (eventType) => {
    const { externalOfferId: _, ...unnamed } = row;
    for (const payload of [
      unnamed,
      { ...row, bindingId: "binding-1" },
      { ...row, externalListingId: "" },
      { ...row, externalListingId: "x".repeat(513) },
      { ...offer, variation: undefined },
      { ...offer, externalOfferId: "" },
    ])
      expect(() => channelListingEventCodec.decode({ eventType, payload } as never)).toThrow();
  });
});

describe("channel-listing-closed-event-history", () => {
  const legacySettings = {
    titlePrefix: "",
    titleSuffix: "",
    descriptionFooter: "",
    categoryAllowlist: [],
    excludedListingIds: [],
  };

  it("decodes historical settings without a publish quantity cap as null", () => {
    expect(
      channelPublicationConfigurationEventCodec.decode({
        eventType: "channels.channel-publication-configuration.settings-replaced",
        payload: { connectionId: "connection-1", settings: legacySettings },
      }),
    ).toMatchObject({ data: { settings: { ...legacySettings, publishQuantityCap: null } } });
    expect(legacySettings).not.toHaveProperty("publishQuantityCap");
  });

  it.each([null, 1, 2, 1_000])("round-trips publish quantity cap %s", (publishQuantityCap) => {
    const settings = { ...legacySettings, publishQuantityCap, lowStockWithholdUnits: null, priceIncreasePercent: null };
    const original = {
      type: "channels.channel-publication-configuration.settings-replaced" as const,
      data: { connectionId: "connection-1", settings },
    };
    expect(
      channelPublicationConfigurationEventCodec.decode(channelPublicationConfigurationEventCodec.encode(original)),
    ).toEqual(original);
  });

  it("tells every category from none, and refuses anything else", () => {
    const decode = (categoryAllowlist: unknown) =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: "channels.channel-publication-configuration.settings-replaced",
        payload: { connectionId: "connection-1", settings: { ...legacySettings, categoryAllowlist } } as never,
      });
    expect(decode(null)).toMatchObject({ data: { settings: { categoryAllowlist: null } } });
    expect(decode([])).toMatchObject({ data: { settings: { categoryAllowlist: [] } } });
    for (const invalid of [undefined, "cards", [1]]) expect(() => decode(invalid), String(invalid)).toThrow();
  });

  it.each([0, 1_001, 1.5, -1, "2", undefined])("rejects invalid publish quantity cap %s", (publishQuantityCap) => {
    const settings = { ...legacySettings, publishQuantityCap };
    expect(() => assertChannelPublicationSettingsPayload(settings)).toThrow();
    expect(() =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: "channels.channel-publication-configuration.settings-replaced",
        payload: { connectionId: "connection-1", settings } as never,
      }),
    ).toThrow();
  });

  it("replays old settings-replaced events with low-stock withhold off without rewriting history", () => {
    const stored = {
      eventType: "channels.channel-publication-configuration.settings-replaced",
      payload: { connectionId: "connection-1", settings: { ...legacySettings, publishQuantityCap: 2 } },
    };
    const decoded = channelPublicationConfigurationEventCodec.decode(stored);
    expect(
      evolveChannelPublicationConfiguration(initialChannelPublicationConfigurationState, decoded).settings,
    ).toEqual({ ...legacySettings, publishQuantityCap: 2, lowStockWithholdUnits: null, priceIncreasePercent: null });
    expect(stored.payload.settings).not.toHaveProperty("lowStockWithholdUnits");
  });

  it.each([null, 1, 1_000])("round-trips low-stock withhold %s", (lowStockWithholdUnits) => {
    const original = {
      type: "channels.channel-publication-configuration.settings-replaced" as const,
      data: {
        connectionId: "connection-1",
        settings: { ...legacySettings, publishQuantityCap: null, lowStockWithholdUnits, priceIncreasePercent: null },
      },
    };
    expect(
      channelPublicationConfigurationEventCodec.decode(channelPublicationConfigurationEventCodec.encode(original)),
    ).toEqual(original);
  });

  it.each([0, 1_001, 1.5, -1, "1", undefined])("rejects invalid low-stock withhold %s", (lowStockWithholdUnits) => {
    expect(() =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: "channels.channel-publication-configuration.settings-replaced",
        payload: { connectionId: "connection-1", settings: { ...legacySettings, lowStockWithholdUnits } } as never,
      }),
    ).toThrow("Invalid closed Channels desired-state event.");
  });

  it.each([null, 1, 100])("round-trips price increase %s", (priceIncreasePercent) => {
    const original = {
      type: "channels.channel-publication-configuration.settings-replaced" as const,
      data: {
        connectionId: "connection-1",
        settings: { ...legacySettings, publishQuantityCap: null, lowStockWithholdUnits: null, priceIncreasePercent },
      },
    };
    expect(
      channelPublicationConfigurationEventCodec.decode(channelPublicationConfigurationEventCodec.encode(original)),
    ).toEqual(original);
  });

  it.each([0, 101, 1.5, -10, "10", undefined])("rejects invalid price increase %s", (priceIncreasePercent) => {
    expect(() =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: "channels.channel-publication-configuration.settings-replaced",
        payload: { connectionId: "connection-1", settings: { ...legacySettings, priceIncreasePercent } } as never,
      }),
    ).toThrow("Invalid closed Channels desired-state event.");
  });

  describe("the publication rules a later release may save", () => {
    const type = "channels.channel-publication-configuration.settings-replaced" as const;
    const settings = {
      ...legacySettings,
      publishQuantityCap: null,
      lowStockWithholdUnits: null,
      priceIncreasePercent: null,
    };
    const decode = (added: Record<string, unknown>) =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: type,
        payload: { connectionId: "connection-1", settings: { ...settings, ...added } } as never,
      });

    it.each([
      { minimumPriceAmountMinor: 1 },
      { minimumPriceAmountMinor: 100_000_000 },
      { unmatchedCondition: "state" },
      { unmatchedCondition: "near-mint" },
      { minimumPriceAmountMinor: 25, unmatchedCondition: "skip" },
    ] as const)("round-trips %j", (added) => {
      const original = { type, data: { connectionId: "connection-1", settings: { ...settings, ...added } } };
      expect(
        channelPublicationConfigurationEventCodec.decode(channelPublicationConfigurationEventCodec.encode(original)),
      ).toEqual(original);
    });

    it("leaves out what is absent or null, so releases that do not know the names still read the event", () => {
      for (const added of [{}, { minimumPriceAmountMinor: null, unmatchedCondition: null }]) {
        const event = decode(added);
        expect(event.data).toStrictEqual({ connectionId: "connection-1", settings });
        expect(channelPublicationConfigurationEventCodec.encode(event).payload).toStrictEqual(event.data);
      }
    });

    it.each([
      { minimumPriceAmountMinor: 0 },
      { minimumPriceAmountMinor: 100_000_001 },
      { minimumPriceAmountMinor: 1.5 },
      { minimumPriceAmountMinor: "1" },
      { unmatchedCondition: "" },
      { unmatchedCondition: "played" },
    ])("refuses %j", (added) => {
      expect(() => decode(added)).toThrow("Invalid closed Channels desired-state event.");
    });
  });

  it("round-trips the dedicated shipped-message event and rejects invalid templates", () => {
    const original = {
      type: "channels.channel-publication-configuration.shipped-message-replaced" as const,
      data: {
        connectionId: "connection-1",
        shippedMessage: { enabled: true, template: defaultShippedMessageTemplate },
      },
    };
    expect(
      channelPublicationConfigurationEventCodec.decode(channelPublicationConfigurationEventCodec.encode(original)),
    ).toEqual(original);
    expect(() =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: original.type,
        payload: { connectionId: "connection-1", shippedMessage: { enabled: true, template: "<b>{trackingLink}</b>" } },
      }),
    ).toThrow();
  });

  it("rejects unsupported event types in every retained aggregate", () => {
    for (const codec of [
      channelPublicationConfigurationEventCodec,
      channelListingEventCodec,
      channelListingReconciliationEventCodec,
    ]) {
      expect(() => codec.decode({ eventType: "channels.poisoned", payload: {} })).toThrow(
        "Unsupported Channels desired-state event type.",
      );
    }
  });

  it("rejects unknown nested keys instead of tolerating poisoned retained history", () => {
    expect(() =>
      channelPublicationConfigurationEventCodec.decode({
        eventType: "channels.channel-publication-configuration.settings-replaced",
        payload: {
          connectionId: "connection-1",
          settings: {
            titlePrefix: "",
            titleSuffix: "",
            descriptionFooter: "",
            categoryAllowlist: [],
            excludedListingIds: [],
            poisoned: true,
          },
        },
      }),
    ).toThrow("Invalid closed Channels desired-state event.");
  });
});
