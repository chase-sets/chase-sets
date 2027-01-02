import { sendCatalogProviderRequest, type ProviderSendProvider } from "./provider-send-admission";

/**
 * Where each provider keeps its pictures. Catalog asks no other host for one, whatever address a
 * provider record holds. TCGplayer has none on purpose: Chase Sets never sends it a request.
 */
const PICTURE_HOSTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["lorcanajson", ["images.lorcanajson.org"]],
  ["lorcast", ["cards.lorcast.io"]],
  ["scrydex", ["images.scrydex.com", "cdn.scrydex.com"]],
  ["scryfall", ["cards.scryfall.io"]],
  // The second has the pictures listed in `tcgdex/pokemon-tcg-data-pictures.json`, which TCGdex lacks.
  ["tcgdex", ["assets.tcgdex.net", "images.pokemontcg.io"]],
  ["ygojson", ["ms.yugipedia.com"]],
  // The second has the scans listed in `ygoprodeck/ygojson-pictures.json`, of cards with several artworks.
  ["ygoprodeck", ["images.ygoprodeck.com", "ms.yugipedia.com"]],
]);

/** Hosts a provider's own host sends us on to. They are asked only then, never for an address a record holds. */
const PICTURE_REDIRECT_HOSTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["ygojson", ["img.yugipedia.com"]],
  ["ygoprodeck", ["img.yugipedia.com"]],
]);

/** These hosts append a numeric timestamp to an address so that a changed picture is fetched again. */
const TIMESTAMPED_PROVIDERS = ["lorcast", "scryfall"];

const MAX_REDIRECTS = 3;

/** An address, or one it redirected to, that Catalog does not know as the provider's. It is never asked. */
export class PictureHostRefusedError extends Error {
  constructor() {
    super("Catalog asks only known picture hosts for a picture.");
    this.name = "PictureHostRefusedError";
  }
}

/** An address that redirected more often than Catalog follows. */
export class PictureRedirectLimitError extends Error {
  constructor() {
    super("A picture address redirected too many times.");
    this.name = "PictureRedirectLimitError";
  }
}

export function isKnownPictureUrl(providerKey: string, url: string): boolean {
  return isPictureUrlOn(PICTURE_HOSTS.get(providerKey), providerKey, url);
}

function isPictureUrlOn(hosts: readonly string[] | undefined, providerKey: string, url: string): boolean {
  const destination = URL.parse(url);
  if (!destination || !hosts?.includes(destination.hostname)) return false;
  const timestamp = TIMESTAMPED_PROVIDERS.includes(providerKey) && /^\?\d+$/.test(destination.search);
  return (
    destination.protocol === "https:" &&
    !destination.username &&
    !destination.password &&
    !destination.port &&
    !destination.hash &&
    (!destination.search || timestamp)
  );
}

/** The record's first picture on a known host. A page shows only this one, so no browser is sent anywhere else. */
export function knownPictureUrl(record: Readonly<{ provider_key: string; normalized: unknown }>): string | null {
  // A stored record can lack the list, or hold something else in its place.
  const urls: unknown = (record.normalized as Readonly<{ imageUrls?: unknown }> | null)?.imageUrls;
  if (!Array.isArray(urls)) return null;
  return urls.find((url) => typeof url === "string" && isKnownPictureUrl(record.provider_key, url)) ?? null;
}

/** Asks for a picture and follows its redirects itself, so that each address is checked before it is asked. */
export async function fetchKnownPicture(input: {
  provider: ProviderSendProvider;
  providerKey: string;
  url: string;
  fetcher: typeof globalThis.fetch;
  init?: RequestInit;
}): Promise<Response> {
  let url = input.url;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const known =
      isKnownPictureUrl(input.providerKey, url) ||
      (redirects > 0 && isPictureUrlOn(PICTURE_REDIRECT_HOSTS.get(input.providerKey), input.providerKey, url));
    if (!known) throw new PictureHostRefusedError();
    const response = await sendCatalogProviderRequest(
      input.provider,
      input.fetcher,
      url,
      { ...input.init, redirect: "manual" },
      "asset",
    );
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) return response;
    await response.body?.cancel();
    url = URL.parse(location, url)?.href ?? "";
  }
  throw new PictureRedirectLimitError();
}
