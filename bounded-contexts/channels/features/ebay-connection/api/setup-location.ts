import { createHash } from "node:crypto";
import type { ChannelStorageLocationShipFrom } from "../../connections/domain/contracts";
import { ebayHosts, type EbayGrant } from "../domain/configuration";
import { EbaySetupError } from "../domain/setup-material";

export type SetupWrite = (
  url: string,
  accessToken: string,
  body: string | null,
  signal: AbortSignal,
) => Promise<"answered" | "refused" | "forbidden">;

export const writeEbayLocation: SetupWrite = async (url, accessToken, body, signal) => {
  const response = await fetch(url, {
    method: "POST",
    signal,
    redirect: "error",
    cache: "no-store",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "Accept-Language": "en-US",
      "Content-Language": "en-US",
    },
    body,
  });
  await response.body?.cancel();
  if (response.status === 400) return "refused";
  return response.status === 403 ? "forbidden" : "answered";
};

/** eBay accepts a warehouse with only its postal code and country; nothing else is needed or sent. */
export function usableShipFrom(value: ChannelStorageLocationShipFrom | null): ChannelStorageLocationShipFrom {
  const postalCode = value?.postalCode.trim() ?? "";
  const country = value?.country.trim() ?? "";
  if (!value || !/^[A-Z]{2}$/.test(country) || !/^[A-Za-z0-9][A-Za-z0-9 -]{1,15}$/.test(postalCode))
    throw new EbaySetupError("location-address");
  return { name: value.name.slice(0, 1000), postalCode, country };
}

/**
 * The same storage location and address always give the same eBay key, so asking again after a
 * lost answer, or after connecting the same eBay account again, finds the first location instead
 * of making a second one. eBay never changes a location's address, so a corrected address gives a
 * new key and the earlier location stays on eBay, unused. eBay allows 36 characters.
 */
export function createdLocationKey(
  storageLocationId: string,
  { postalCode, country }: ChannelStorageLocationShipFrom,
): string {
  const material = JSON.stringify([storageLocationId, country, postalCode]);
  return `cs-${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 32)}`;
}

/** How long one save may spend on new eBay locations; any left over are finished by the next save. */
export const locationCreationBudgetMs = 20_000;

const locationUrl = ({ environment }: EbayGrant, key: string) =>
  `${ebayHosts(environment).api}/sell/inventory/v1/location/${key}`;

/**
 * Sends one creation, and says what to tell the seller if eBay's own list does not show the
 * location afterwards. This answer alone never counts as created.
 */
export async function createEbayLocation(
  grant: EbayGrant,
  key: string,
  { name, postalCode, country }: ChannelStorageLocationShipFrom,
  signal: AbortSignal,
  write: SetupWrite = writeEbayLocation,
): Promise<EbaySetupError["code"]> {
  const body = JSON.stringify({
    name,
    location: { address: { postalCode, country } },
    locationTypes: ["WAREHOUSE"],
    merchantLocationStatus: "ENABLED",
  });
  try {
    const answer = await write(locationUrl(grant, key), grant.accessToken, body, signal);
    if (answer === "refused") return "location-address";
    return answer === "forbidden" ? "location-permission" : "location-unconfirmed";
  } catch {
    return "location-unconfirmed";
  }
}

/** Turns a location Chase Sets made earlier back on, when the seller disabled it and now asks for it again. */
export async function enableEbayLocation(
  grant: EbayGrant,
  key: string,
  signal: AbortSignal,
  write: SetupWrite = writeEbayLocation,
): Promise<EbaySetupError["code"]> {
  try {
    const answer = await write(`${locationUrl(grant, key)}/enable`, grant.accessToken, null, signal);
    return answer === "forbidden" ? "location-permission" : "location-unconfirmed";
  } catch {
    return "location-unconfirmed";
  }
}
