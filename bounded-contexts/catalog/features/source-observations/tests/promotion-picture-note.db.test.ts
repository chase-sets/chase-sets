import { describe, expect, it, vi } from "vitest";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { seedContext as context } from "../../../support/seed-support/context";
import {
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemCommand,
  type CatalogItemEvent,
} from "../../catalog-items/domain/domain";
import tcgdexCard from "../api/__fixtures__/tcgdex/normal.json";
import { sourceObservationTargetId } from "../api/promotion/promotion-target-identity";
import { usePromotionPictures } from "./promotion-picture-fixture";
import { usePromotionTargetExclusionFixture } from "./promotion-target-exclusion-fixture";
import { earlierSourceObservations } from "./stepwise-promotion-session";

const words = vi.hoisted(() => ({
  ofNow: "The picture shows another print of this card.",
  ofBefore:
    "TCGDex provides one image for this card number. This Catalog Item represents the Reverse Holofoil variant, so the image may not show the exact foil or pattern.",
  spoken: "",
}));
// Lets a promotion write the sentence an earlier release wrote.
vi.mock("../api/providers/tcgdex/other-print-note", () => ({
  get otherPrintNote() {
    return words.spoken || words.ofNow;
  },
}));

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for the picture note DB proof.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("the picture note of a card promoted on its own", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  const { record } = usePromotionTargetExclusionFixture(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "promotion_picture_note", prepare),
    (fresh) => {
      ({ pool, services } = fresh);
    },
  );
  const { storage, serve } = usePromotionPictures();
  const id = "note-A";
  const targetId = sourceObservationTargetId(id);
  const imageBaseUrl = "https://assets.tcgdex.net/en/sv/sv01/001";

  const recordCard = (
    illustrator: string,
    imageDisclaimer: string | null,
    more: Readonly<Record<string, unknown>> = {},
  ) =>
    record(id, undefined, {
      card: { ...tcgdexCard.card, illustrator },
      catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, illustrator },
      imageBaseUrl,
      imageDisclaimer,
      ...more,
    } as never);
  const ofThisRelease = () => createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations;
  const promoteCard = () => ofThisRelease().promoteObservation({ observationId: id, context });
  const change = (command: CatalogItemCommand) =>
    services.items.commandHandler({ streamId: `catalog.item-${targetId}`, command, context });
  const history = () =>
    readCompleteStream(createPostgresEventStore({ pool }), { streamId: `catalog.item-${targetId}` });
  const item = async () =>
    (await history())
      .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
      .reduce(evolveCatalogItem, initialCatalogItemState);
  const description = async () => (await item()).description.values.en;
  const describeItem = async (text: string) => {
    const { languageCode, title, subtitle } = await item();
    await change({
      type: "ReviseCatalogItemMetadata",
      languageCode,
      title: title!,
      subtitle,
      description: { defaultLocale: "en", values: { en: text } },
    });
  };
  const project = () => drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);

  /** An earlier release: it writes its own sentence, and may stop right after it bound the plan. */
  async function asBefore(run: () => Promise<unknown>) {
    words.spoken = words.ofBefore;
    try {
      return await run();
    } finally {
      words.spoken = "";
    }
  }
  const boundBefore = () =>
    asBefore(async () => {
      const connect = pool.connect.bind(pool);
      let bound = false;
      const spy = vi.spyOn(pool, "connect").mockImplementation((...args: unknown[]) => {
        if (bound) return Promise.reject(new Error("synthetic-promotion-crash"));
        if (typeof args[0] === "function") return Reflect.apply(connect, pool, args);
        return connect().then((client) => {
          const query = client.query.bind(client);
          return new Proxy(client, {
            get(target, key) {
              if (key !== "query") {
                const value = Reflect.get(target, key, target);
                return typeof value === "function" ? value.bind(target) : value;
              }
              return async (sql: string, values?: readonly unknown[]) => {
                const result = await query(sql, values);
                if (sql === "COMMIT" && (await isPlanBound())) bound = true;
                return result;
              };
            },
          });
        });
      });
      await expect(
        earlierSourceObservations(pool, services, storage).promoteObservation({ observationId: id, context }),
      ).rejects.toThrow("synthetic-promotion-crash");
      spy.mockRestore();
    });
  const isPlanBound = async () =>
    (
      await pool.query(
        "SELECT 1 FROM event_store_events WHERE stream_id LIKE 'catalog.promotion-target-%' AND payload::text LIKE $1 LIMIT 1",
        [`%${words.ofBefore}%`],
      )
    ).rows.length > 0;

  it("is written, put in today's words, and taken away with a picture of its own", async () => {
    await serve("#884422");
    await recordCard("first", words.ofBefore);
    await asBefore(promoteCard);
    expect(await description()).toBe(words.ofBefore);

    await promoteCard();
    expect(await description()).toBe(words.ofNow);
    await recordCard("second", null);
    await promoteCard();
    expect(await description()).toBe("");
  });

  it.each(["promoted again", "reapplied"])("leaves words a person typed when the card is %s", async (how) => {
    await serve("#884422");
    await recordCard("first", words.ofNow);
    await promoteCard();
    await describeItem("Signed by the artist.");
    for (const illustrator of ["second", "third"]) {
      await recordCard(illustrator, words.ofNow);
      await promoteCard();
      if (how === "reapplied") {
        await project();
        expect(
          await ofThisRelease().reapplyObservations({
            observationIds: [id],
            context,
            reapplyProfileMode: "current-active-profile",
          }),
        ).toMatchObject({ failed: 0, reapplied: 1 });
      }
      expect(JSON.stringify((await item()).fieldValues)).toContain(illustrator);
      expect(await description()).toBe("Signed by the artist.");
    }
  });

  it("is not written beside an operator's picture", async () => {
    await serve("#884422");
    await recordCard("first", words.ofNow);
    await promoteCard();
    await change({ type: "SetCatalogItemImageUrls", imageUrls: ["https://assets.example/operator.webp"] });
    for (const illustrator of ["second", "third"]) {
      await recordCard(illustrator, words.ofNow);
      await promoteCard();
      expect(await description()).toBe("");
    }
  });

  it("goes when the record names no picture any more", async () => {
    await serve("#884422");
    await recordCard("first", words.ofNow);
    await promoteCard();
    await recordCard("second", null, { imageBaseUrl: null });
    await promoteCard();
    expect(await item()).toMatchObject({ productAssetSets: [], description: { values: { en: "" } } });
  });

  it("accepts an Item whose plan an earlier release recorded, and a later plan that left typed words", async () => {
    await serve("#884422");
    await recordCard("first", words.ofBefore);
    await asBefore(promoteCard);
    // An Item from before plans were bound is proven by planning it again.
    await pool.query("DELETE FROM event_store_events WHERE stream_id LIKE 'catalog.promotion-target-%'");
    await promoteCard();
    await describeItem("Signed by the artist.");
    await promoteCard();
    await promoteCard();
    expect(await description()).toBe("Signed by the artist.");
  });

  it("stays with a kept picture, and goes once the print's own picture is there", async () => {
    const unnamed = {
      imageBaseUrl: "https://assets.tcgdex.net/en/me/mep/027",
      sourceImageUrls: ["https://assets.tcgdex.net/en/me/mep/027/high.webp"],
      sourcePayload: { id: "mep-027", localId: "027" },
    };
    await serve("#884422");
    await recordCard("first", words.ofNow, unnamed);
    await promoteCard();
    // The record names no address itself, so a missing file leaves the picture the Item has.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    for (const illustrator of ["second", "third"]) {
      await recordCard(illustrator, null, unnamed);
      await promoteCard();
      expect(await description()).toBe(words.ofNow);
    }
    await serve("#224488");
    await promoteCard();
    expect(await description()).toBe("");
  });

  it("finishes a first promotion with the sentence it was bound with", async () => {
    await serve("#884422");
    await recordCard("first", words.ofBefore);
    await boundBefore();
    expect(await history()).toEqual([]);
    await promoteCard();
    expect(await description()).toBe(words.ofBefore);
    await promoteCard();
    expect(await description()).toBe(words.ofNow);
  });

  it("finishes a refresh with the sentence it was bound with", async () => {
    await serve("#884422");
    await recordCard("first", null);
    await promoteCard();
    await recordCard("second", words.ofBefore);
    await boundBefore();
    await promoteCard();
    expect(await description()).toBe(words.ofBefore);
    expect(JSON.stringify((await item()).fieldValues)).toContain("second");
  });
});
