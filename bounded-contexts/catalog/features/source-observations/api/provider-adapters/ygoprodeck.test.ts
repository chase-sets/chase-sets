import { describe, expect, it } from "vitest";

import {
  createYgoprodeckProviderAdapter,
  createYgoprodeckValidationProviderAdapter,
  runYgoprodeckCardReferenceValidationDryRun,
  runYgoprodeckSetReferenceValidationDryRun,
  YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
  YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
} from "./ygoprodeck";
import type { ProviderPayloadEnvelope } from "./provider-adapter";

describe("YGOPRODeck provider adapter", () => {
  it("serves Yu-Gi-Oh set and card option queries through the provider adapter boundary", async () => {
    const adapter = createYgoprodeckValidationProviderAdapter();
    const units = await adapter.listIntegrationUnits();
    const sets = await adapter.listOptions({
      unitKey: YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
      optionKind: "sets",
    });
    const cards = await adapter.listOptions({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      optionKind: "cards",
      parentValues: { setName: "Starter Deck: Yugi" },
    });

    expect(units.map((unit) => unit.unitKey)).toEqual([
      YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
    ]);
    expect(sets.items).toEqual([
      {
        value: "Starter Deck: Yugi",
        label: "Starter Deck: Yugi",
        metadata: {
          setName: "Starter Deck: Yugi",
          setCode: "SDY",
          cardCount: "50",
          releaseDate: "2002-03-29",
        },
      },
    ]);
    expect(cards.items).toEqual([
      {
        value: "46986414:SDY-006",
        label: "Dark Magician #SDY-006",
        parentValue: "Starter Deck: Yugi",
        metadata: expect.objectContaining({
          cardId: "46986414",
          setName: "Starter Deck: Yugi",
          setCode: "SDY-006",
          rarity: "Ultra Rare",
          cardType: "Normal Monster",
          imageEvidenceAvailable: "true",
        }),
      },
    ]);
  });

  it("plans and fetches card payload envelopes with provenance while excluding price fields", async () => {
    const adapter = createYgoprodeckValidationProviderAdapter();
    const progress: unknown[] = [];
    const plan = await adapter.planImport({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      scopeKey: "single-card",
      values: { cardId: "46986414", printCode: "SDY-006" },
    });
    const payloads = await collectPayloads(
      adapter.fetchPayloads(plan, {
        onProgress: (event) => {
          progress.push(event);
        },
      }),
    );

    expect(plan).toMatchObject({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      planKey: "ygoprodeck:card:46986414:sdy-006",
      estimatedPayloads: 1,
      transportSteps: ["Fetch YGOPRODeck card information", "Select card print payload", "Attach card provenance"],
    });
    expect(payloads).toEqual([
      expect.objectContaining({
        unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
        providerKey: "ygoprodeck",
        externalKey: "card:46986414:SDY-006:starter-deck-yugi:ultra-rare",
        provenance: expect.objectContaining({
          fetchedAt: "2026-06-21T00:00:00.000Z",
          sourceUrl: "https://db.ygoprodeck.com/api/v7/cardinfo.php?id=46986414",
          contentHash: expect.stringMatching(/^sha256:/),
        }),
        payload: expect.objectContaining({
          kind: "single-card",
          selectedPrint: expect.objectContaining({ set_code: "SDY-006" }),
          imageUrls: ["https://images.ygoprodeck.com/images/cards/46986414.jpg"],
        }),
      }),
    ]);
    expect(JSON.stringify(payloads)).not.toMatch(/card_prices|set_price|tcgplayer_price|cardmarket_price/i);
    expect(JSON.stringify(payloads[0]?.payload)).toMatch(/card_images/);
    expect(progress).toEqual([{ phase: "fetching", completed: 1, total: 1, currentLabel: "Dark Magician" }]);
  });

  it.each([
    ["one picture", [picture("46986414")], [picture("46986414").image_url]],
    ["the same picture twice", [picture("46986414"), picture("46986414")], [picture("46986414").image_url]],
    ["alternate art, which could be another print's", [picture("46986414"), picture("46986415")], undefined],
    ["an entry without an address, which could be other art", [picture("46986414"), {}], undefined],
    ["no picture", [], undefined],
  ])("gives each print of a set its card's picture for a card with %s", async (_, card_images, expected) => {
    const set_name = "Glorious Victors";
    const prints = ["Common", "Super Rare"].map((set_rarity) => ({ set_name, set_code: "GLAS-EN001", set_rarity }));
    const adapter = createYgoprodeckProviderAdapter({
      fetch: async () =>
        Response.json({ data: [{ id: 46986414, name: "Dark Magician", card_sets: prints, card_images }] }),
    });
    const plan = await adapter.planImport({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      scopeKey: "set",
      values: { setName: set_name },
    });
    const payloads = await collectPayloads(adapter.fetchPayloads(plan));

    expect(payloads.map(({ payload }) => payload.kind === "single-card" && payload.imageUrls)).toEqual([
      expected,
      expected,
    ]);
  });

  it("gives a print of a card with alternate art the scan listed for its code and rarity", async () => {
    const print = (set_code: string, set_rarity: string) => ({
      set_name: "Starter Deck: Yugi",
      set_code,
      set_rarity,
    });
    const card = {
      name: "Dark Magician",
      card_sets: [print("SDY-006", "Ultra Rare"), print("SDY-006", "Common"), print("SDY-999", "Ultra Rare")],
    };
    const adapter = createYgoprodeckProviderAdapter({
      fetch: async () =>
        Response.json({
          data: [
            { ...card, id: 46986415, card_images: [picture("46986415"), picture("46986414")] },
            { ...card, id: 46986414, card_images: [picture("46986414")] },
            { ...card, id: 1, name: "Vorse Raider", card_images: [picture("1"), picture("2")] },
          ],
        }),
    });
    const plan = await adapter.planImport({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      scopeKey: "set",
      values: { setName: "Starter Deck: Yugi" },
    });
    const payloads = await collectPayloads(adapter.fetchPayloads(plan));

    const own = [picture("46986414").image_url];
    expect(payloads.map(({ payload }) => payload.kind === "single-card" && payload.imageUrls)).toEqual([
      ["https://ms.yugipedia.com//8/84/DarkMagician-SDY-NA-UR-1E.png"],
      undefined,
      undefined,
      own,
      own,
      own,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("plans a guided set-code selection as a set-scoped card import", async () => {
    const adapter = createYgoprodeckValidationProviderAdapter();
    const plan = await adapter.planImport({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      scopeKey: "set",
      values: { setCode: "RA01" },
    });

    expect(plan).toMatchObject({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      planKey: "ygoprodeck:cards:set:ra01",
      scope: {
        scopeKey: "set",
        values: { setCode: "RA01", setIdentity: "RA01" },
      },
      transportSteps: ["Fetch YGOPRODeck cards by card set", "Select card print payloads", "Attach card provenance"],
    });
  });

  it("plans and fetches set reference envelopes from the shared set list endpoint", async () => {
    const adapter = createYgoprodeckValidationProviderAdapter();
    const plan = await adapter.planImport({
      unitKey: YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
      scopeKey: "set",
      values: { setName: "Starter Deck: Yugi" },
    });
    const payloads = await collectPayloads(adapter.fetchPayloads(plan));

    expect(plan).toMatchObject({
      unitKey: YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
      planKey: "ygoprodeck:set:starter-deck-yugi",
      estimatedPayloads: 1,
      transportSteps: ["Fetch YGOPRODeck card set list", "Select set reference", "Attach set provenance"],
    });
    expect(payloads).toEqual([
      expect.objectContaining({
        unitKey: YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
        providerKey: "ygoprodeck",
        externalKey: "set:SDY",
        provenance: expect.objectContaining({
          sourceUrl: "https://db.ygoprodeck.com/api/v7/cardsets.php",
          sourceUpdatedAt: "2002-03-29",
          contentHash: expect.stringMatching(/^sha256:/),
        }),
        payload: {
          kind: "set-reference",
          set: {
            set_name: "Starter Deck: Yugi",
            set_code: "SDY",
            num_of_cards: 50,
            tcg_date: "2002-03-29",
          },
          sourceUrl: "https://db.ygoprodeck.com/api/v7/cardsets.php",
        },
      }),
    ]);
  });

  it("proves card and set reference dry-runs without price facts or hotlinked promoted imagery", async () => {
    const card = await runYgoprodeckCardReferenceValidationDryRun();
    const set = await runYgoprodeckSetReferenceValidationDryRun();

    expect(card).toMatchObject({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      profileVersion: "ygoprodeck-validation-2026.06.21",
      observations: [
        {
          providerKey: "ygoprodeck",
          externalKey: "card:46986414:SDY-006:starter-deck-yugi:ultra-rare",
          normalizedFacts: {
            name: "Dark Magician",
            passcode: "46986414",
            setName: "Starter Deck: Yugi",
            setCode: "SDY-006",
            rarity: "Ultra Rare",
            cardType: "Normal Monster",
            frameType: "normal",
            race: "Spellcaster",
            attribute: "DARK",
            imageEvidenceCount: "1",
          },
        },
      ],
      diagnostics: [],
    });
    expect(set).toMatchObject({
      unitKey: YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
      profileVersion: "ygoprodeck-validation-2026.06.21",
      observations: [
        {
          providerKey: "ygoprodeck",
          externalKey: "set:SDY",
          normalizedFacts: {
            name: "Starter Deck: Yugi",
            setCode: "SDY",
            releaseDate: "2002-03-29",
            cardCount: "50",
            productLineName: "Yu-Gi-Oh!",
          },
        },
      ],
      diagnostics: [],
    });
    expect(JSON.stringify([...card.observations, ...set.observations])).not.toMatch(
      /price|image_url|images\.ygoprodeck\.com/i,
    );
  });

  it("keeps credentials not-required and diagnostics focused on transport governance", async () => {
    const adapter = createYgoprodeckValidationProviderAdapter();

    await expect(adapter.getCredentialReadiness()).resolves.toEqual([
      expect.objectContaining({
        providerKey: "ygoprodeck",
        unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
        requirement: "not-required",
        sourceKind: "none",
        importBlocking: false,
      }),
      expect.objectContaining({
        providerKey: "ygoprodeck",
        unitKey: YGOPRODECK_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
        requirement: "not-required",
        sourceKind: "none",
        importBlocking: false,
      }),
    ]);
    await expect(adapter.getTransportDiagnostics()).resolves.toEqual([
      expect.objectContaining({
        code: "ygoprodeck-public-api-transport-configured",
        severity: "info",
        retryAfterSeconds: 1,
      }),
      expect.objectContaining({
        code: "ygoprodeck-public-api-transport-configured",
        severity: "info",
        retryAfterSeconds: 1,
      }),
    ]);
  });

  it("records every number and rarity a card has in the imported set", async () => {
    expect(
      await importSet([
        { set_code: "JUSH-EN040", set_rarity: "Starlight Rare" },
        { set_code: "JUSH-EN040", set_rarity: "Super Rare" },
        { set_code: "JUSH-EN099", set_rarity: "Super Rare" },
        { set_name: "Another Set", set_code: "OTHR-EN001", set_rarity: "Common" },
      ]),
    ).toEqual([
      ["card:1:JUSH-EN040:justice-hunters:starlight-rare", "Starlight Rare"],
      ["card:1:JUSH-EN040:justice-hunters:super-rare", "Super Rare"],
      ["card:1:JUSH-EN099:justice-hunters:super-rare", "Super Rare"],
    ]);
  });

  it("keeps an anniversary reprint apart from the original that shares its number and rarity", async () => {
    const prints = [
      { set_name: "Metal Raiders", set_code: "MRD-EN061", set_rarity: "Common" },
      { set_name: "Metal Raiders (25th Anniversary Edition)", set_code: "MRD-EN061", set_rarity: "Common" },
    ];

    expect(await importSet(prints, "Metal Raiders")).toEqual([["card:1:MRD-EN061:metal-raiders:common", "Common"]]);
    expect(await importSet(prints, "Metal Raiders (25th Anniversary Edition)")).toEqual([
      ["card:1:MRD-EN061:metal-raiders-25th-anniversary-edition:common", "Common"],
    ]);
  });

  it.each(["New", "New artwork", "Reprint", "2", "European & Oceanian debut", "force-SMW", " "])(
    "never turns the provider note %j into a rarity",
    async (note) => {
      expect(
        await importSet([
          { set_code: "JUSH-EN001", set_rarity: note },
          { set_code: "JUSH-EN001", set_rarity: "Ultra Rare" },
          { set_code: "JUSH-EN041", set_rarity: note },
        ]),
      ).toEqual([
        ["card:1:JUSH-EN001:justice-hunters:ultra-rare", "Ultra Rare"],
        ["card:1:JUSH-EN041:justice-hunters:unlisted", undefined],
      ]);
    },
  );

  it.each([
    [["Common", "Short Print"], "Common"],
    [["Super Short Print", "Short Print"], "Common"],
    [["Starfoil", "Starfoil Rare"], "Starfoil Rare"],
    [["Extra Secret", "Extra Secret Rare"], "Extra Secret Rare"],
    [["PLatinum Secret Rare", "Platinum Secret Rare"], "Platinum Secret Rare"],
    [["Cr", "Collector's Rare"], "Collector's Rare"],
  ])("records %j as one print", async (spellings, rarity) => {
    const prints = await importSet(spellings.map((set_rarity) => ({ set_code: "JUSH-EN001", set_rarity })));

    expect(prints.map(([, printed]) => printed)).toEqual([rarity]);
  });

  it("imports every rarity of a single card's print code and only that code", async () => {
    const card = testCard([
      { set_code: "JUSH-EN040", set_rarity: "Starlight Rare" },
      { set_code: "JUSH-EN040", set_rarity: "Super Rare" },
      { set_code: "JUSH-EN099", set_rarity: "Super Rare" },
    ]);

    expect(await importPrints(card, { cardId: "1", printCode: "jush-en040" })).toEqual([
      ["card:1:JUSH-EN040:justice-hunters:starlight-rare", "Starlight Rare"],
      ["card:1:JUSH-EN040:justice-hunters:super-rare", "Super Rare"],
    ]);
    expect(await importPrints(card, { cardId: "1" })).toEqual([
      ["card:1:JUSH-EN040:justice-hunters:starlight-rare", "Starlight Rare"],
    ]);
  });

  it("offers each number once with every rarity it is printed in", async () => {
    const card = testCard([
      { set_code: "JUSH-EN040", set_rarity: "Starlight Rare" },
      { set_code: "JUSH-EN040", set_rarity: "Super Rare" },
      { set_code: "JUSH-EN099", set_rarity: "Super Rare" },
    ]);
    const { items } = await adapterServing(card).listOptions({
      unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
      optionKind: "cards",
      parentValues: { setName: "Justice Hunters" },
    });

    expect(items.map((item) => [item.value, item.metadata?.rarity])).toEqual([
      ["1:JUSH-EN040", "Starlight Rare, Super Rare"],
      ["1:JUSH-EN099", "Super Rare"],
    ]);
  });
});

type ListedPrint = Readonly<{ set_name?: string; set_code: string; set_rarity: string }>;

function testCard(prints: readonly ListedPrint[]) {
  return {
    id: 1,
    name: "Test Card",
    type: "Normal Monster",
    card_sets: prints.map((print) => ({ set_name: "Justice Hunters", ...print })),
  };
}

function adapterServing(card: ReturnType<typeof testCard>) {
  return createYgoprodeckProviderAdapter({ fetch: async () => Response.json({ data: [card] }) });
}

function importSet(prints: readonly ListedPrint[], setName = "Justice Hunters") {
  return importPrints(testCard(prints), { setName });
}

async function importPrints(card: ReturnType<typeof testCard>, values: Readonly<Record<string, string>>) {
  const adapter = adapterServing(card);
  const plan = await adapter.planImport({
    unitKey: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    scopeKey: values.cardId ? "single-card" : "set",
    values,
  });
  const payloads = await collectPayloads(adapter.fetchPayloads(plan));
  return payloads.map(({ externalKey, payload }) => [
    externalKey,
    payload.kind === "single-card" ? payload.selectedPrint?.set_rarity : null,
  ]);
}

async function collectPayloads<TPayload>(
  payloads: AsyncIterable<ProviderPayloadEnvelope<TPayload>>,
): Promise<ProviderPayloadEnvelope<TPayload>[]> {
  const collected: ProviderPayloadEnvelope<TPayload>[] = [];

  for await (const payload of payloads) {
    collected.push(payload);
  }

  return collected;
}

function picture(id: string) {
  return { id, image_url: `https://images.ygoprodeck.com/images/cards/${id}.jpg` };
}
