import { describe, expect, it } from "vitest";
import { createLorcastProviderAdapter, LORCAST_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY } from "./adapter";

const unitKey = LORCAST_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY;

async function cardPayload(card: Readonly<Record<string, unknown>>) {
  const adapter = createLorcastProviderAdapter({
    fetch: async () =>
      new Response(
        JSON.stringify([
          {
            id: "crd_1",
            name: "Elsa",
            collector_number: "41",
            set: { id: "set_1", code: "1", name: "The First Chapter", released_at: "2023-08-18" },
            ...card,
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const plan = await adapter.planImport({ unitKey, scopeKey: "set", values: { setCode: "1" } });
  for await (const envelope of adapter.fetchPayloads(plan)) return envelope;
  throw new Error("Expected one Lorcast card.");
}

describe("Lorcast card release date", () => {
  it("leaves out the date and year of a card that has none, even when its set has one", async () => {
    const envelope = await cardPayload({});

    expect(envelope.payload).toMatchObject({ kind: "lorcana-card-reference", releaseDate: null, releaseYear: null });
    expect(envelope.payload.sourceUpdatedAt).toBeNull();
  });

  it("uses the card's own date over its set's", async () => {
    expect((await cardPayload({ released_at: "2024-02-23" })).payload).toMatchObject({
      releaseDate: "2024-02-23",
      releaseYear: "2024",
    });
  });
});
