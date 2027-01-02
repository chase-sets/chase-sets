import { describe, expect, it, vi } from "vitest";
import { fetchKnownPicture, isKnownPictureUrl, knownPictureUrl, PictureHostRefusedError } from "./picture-hosts";

const known: readonly (readonly [string, string])[] = [
  ["lorcanajson", "https://images.lorcanajson.org/cards/en/1/041.webp"],
  ["lorcast", "https://cards.lorcast.io/card/digital/large/synthetic.avif"],
  ["lorcast", "https://cards.lorcast.io/card/digital/large/synthetic.avif?1709690747"],
  ["scrydex", "https://images.scrydex.com/lorcana/synthetic/large"],
  ["scrydex", "https://cdn.scrydex.com/lorcana/synthetic/large"],
  ["scryfall", "https://cards.scryfall.io/normal/front/synthetic.jpg?1790000000"],
  ["tcgdex", "https://assets.tcgdex.net/en/base/base1/43/high.webp"],
  ["tcgdex", "https://images.pokemontcg.io/smp/SM170_hires.png"],
  ["tcgdex", "https://images.scrydex.com/pokemon/base1-4u/large"],
  ["ygojson", "https://ms.yugipedia.com//placeholder/synthetic.png"],
  ["ygoprodeck", "https://images.ygoprodeck.com/images/cards/1.jpg"],
  ["ygoprodeck", "https://ms.yugipedia.com//7/7a/synthetic.png"],
];
const providers = [...new Set(known.map(([providerKey]) => providerKey)), "tcgplayer", "unheard-of"];

describe("known picture hosts", () => {
  it.each(known)("knows where %s keeps its pictures: %s", (providerKey, url) => {
    expect(isKnownPictureUrl(providerKey, url)).toBe(true);
  });

  it.each(providers)("never knows TCGplayer's hosts, Ravensburger's, or an unheard-of one for %s", (providerKey) => {
    for (const url of [
      "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg",
      "https://product-images.tcgplayer.com/1.jpg",
      "https://www.tcgplayer.com/1.jpg",
      "https://tcgplayer.com/1.jpg",
      "https://api.lorcana.ravensburger.com/images/en/set1/1_synthetic.jpg",
      "https://synthetic.invalid/1.jpg",
      "",
      "not an address",
    ])
      expect(isKnownPictureUrl(providerKey, url), url).toBe(false);
  });

  it.each(known)("refuses every other form of %s's address %s", (providerKey, url) => {
    const { hostname, pathname } = new URL(url);
    for (const changed of [
      `http://${hostname}${pathname}`,
      `https://${hostname}:8443${pathname}`,
      `https://user:secret@${hostname}${pathname}`,
      `https://${hostname}${pathname}#part`,
      `https://${hostname}${pathname}?token=synthetic`,
      `https://${hostname}.synthetic.invalid${pathname}`,
      `https://other.${hostname}${pathname}`,
    ])
      expect(isKnownPictureUrl(providerKey, changed), changed).toBe(false);
  });

  it("gives a page the first known address, but never one at Scrydex", () => {
    const shown = (provider_key: string, ...imageUrls: string[]) =>
      knownPictureUrl({ provider_key, normalized: { imageUrls } });
    const own = "https://assets.tcgdex.net/en/base/base1/4/high.webp";
    expect(shown("tcgdex", "https://synthetic.invalid/1.jpg", own)).toBe(own);
    expect(shown("tcgdex", "https://images.scrydex.com/pokemon/base1-4u/large")).toBeNull();
    expect(shown("scrydex", "https://cdn.scrydex.com/onepiece/synthetic/large")).toBeNull();
  });

  const picture = "https://images.lorcanajson.org/cards/en/1/041.webp";
  const ask = (answer: (url: string) => Response, url = picture, providerKey = "lorcanajson") => {
    const fetcher = vi.fn<typeof fetch>(async (input) => answer(String(input)));
    const asked = () => fetcher.mock.calls.map(([input]) => String(input));
    const result = fetchKnownPicture({ providerKey, url, fetcher });
    return { fetcher, asked, result };
  };
  const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

  it("asks for a known address and never lets the transport follow a redirect", async () => {
    const { fetcher, result } = ask(() => new Response("picture"));
    await expect((await result).text()).resolves.toBe("picture");
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(picture, { redirect: "manual" });
  });

  it.each([301, 302, 303, 307, 308])("follows a %i to another of the provider's own hosts", async (status) => {
    const first = "https://images.scrydex.com/lorcana/synthetic/large";
    const target = "https://cdn.scrydex.com/lorcana/synthetic/large";
    const { asked, result } = ask(
      (url) => (url === first ? redirect(target, status) : new Response("picture")),
      first,
      "scrydex",
    );
    await expect((await result).text()).resolves.toBe("picture");
    expect(asked()).toEqual([first, target]);
  });

  it.each(["ygojson", "ygoprodeck"])(
    "asks Yugipedia's second host for %s only when the first leads there",
    async (key) => {
      const first = "https://ms.yugipedia.com//7/7a/synthetic.png";
      const second = "https://img.yugipedia.com/7/7a/synthetic.png";
      expect(isKnownPictureUrl(key, second)).toBe(false);
      await expect(ask(() => new Response("picture"), second, key).result).rejects.toBeInstanceOf(
        PictureHostRefusedError,
      );
      const { asked, result } = ask(
        (url) => (url === first ? redirect(second, 301) : new Response("picture")),
        first,
        key,
      );
      await expect((await result).text()).resolves.toBe("picture");
      expect(asked()).toEqual([first, second]);
    },
  );

  it("does not follow another provider to Yugipedia's second host", async () => {
    const { asked, result } = ask(() => redirect("https://img.yugipedia.com/7/7a/synthetic.png"));
    await expect(result).rejects.toBeInstanceOf(PictureHostRefusedError);
    expect(asked()).toEqual([picture]);
  });

  it("follows a redirect given without its host", async () => {
    const { asked, result } = ask((url) => (url === picture ? redirect("/moved.webp") : new Response("picture")));
    await expect((await result).text()).resolves.toBe("picture");
    expect(asked()).toEqual([picture, "https://images.lorcanajson.org/moved.webp"]);
  });

  it.each([
    "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg",
    "//tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg",
    "https://synthetic.invalid/card.webp",
    "http://images.lorcanajson.org/card.webp",
    "https://[",
  ])("does not ask %s when a known host redirects there", async (target) => {
    const { asked, result } = ask(() => redirect(target));
    await expect(result).rejects.toBeInstanceOf(PictureHostRefusedError);
    expect(asked()).toEqual([picture]);
  });

  it("checks the last of several redirects like the first", async () => {
    const { asked, result } = ask((url) =>
      redirect(url === picture ? "/moved.webp" : "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg"),
    );
    await expect(result).rejects.toBeInstanceOf(PictureHostRefusedError);
    expect(asked()).toEqual([picture, "https://images.lorcanajson.org/moved.webp"]);
  });

  it("gives up on an address that keeps redirecting", async () => {
    const { asked, result } = ask(() => redirect(picture));
    await expect(result).rejects.toThrow("redirected too many times");
    expect(asked()).toHaveLength(4);
  });

  it("does not ask for an address it does not know", async () => {
    const { asked, result } = ask(() => new Response("picture"), "https://synthetic.invalid/card.webp");
    await expect(result).rejects.toBeInstanceOf(PictureHostRefusedError);
    expect(asked()).toEqual([]);
  });
});
