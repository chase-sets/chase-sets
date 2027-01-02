import { expect, it, vi } from "vitest";

import { tcgdexPokemonTcgProviderProfile } from "../../provider-integration-profiles";
import { normalizeTcgdexImageAsset } from "../tcgdex-client";

const cardBack = "a synthetic card back";
vi.mock("./print-pictures", async (original) => ({
  ...(await original<typeof import("./print-pictures")>()),
  scrydexCardBack: (await import("node:crypto")).createHash("sha256").update("a synthetic card back").digest("hex"),
}));

it("takes the card back that Scrydex answers with for no picture", async () => {
  const putObject = vi.fn();
  await expect(
    normalizeTcgdexImageAsset({
      profile: tcgdexPokemonTcgProviderProfile,
      imageBaseUrl: "https://images.scrydex.com/pokemon/base1-4u/large",
      storageBaseKey: "catalog/items/cat_test/product-image",
      observedAt: "2026-05-19T00:00:00.000Z",
      fetcher: async () => new Response(cardBack, { headers: { "content-type": "image/png" } }),
      assetStorage: { putObject },
    }),
  ).rejects.toMatchObject({ cause: { name: "BoundedHttpObjectError", code: "not-found" } });
  expect(putObject).not.toHaveBeenCalled();
});
