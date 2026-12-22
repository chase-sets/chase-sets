import { createHash } from "node:crypto";
import type { ChannelStorageLocationShipFrom } from "../../connections/domain/contracts";
import { ebayHosts, type EbayGrant } from "../domain/configuration";
import { EbaySetupError } from "../domain/setup-material";

export type SetupWrite = (
  url: string,
  accessToken: string,
  body: string,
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
  return { name: value.name, postalCode, country };
}

/**
 * The same storage location and address always give the same eBay key, so asking again after a
 * lost answer finds the first location instead of making a second one. A corrected address gives
 * a new key, so an earlier location with the old address is never reused. eBay allows 36 characters.
 */
export function createdLocationKey(
  connectionId: string,
  storageLocationId: string,
  { postalCode, country }: ChannelStorageLocationShipFrom,
): string {
  const material = JSON.stringify([connectionId, storageLocationId, country, postalCode]);
  return `cs-${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 32)}`;
}

/**
 * Sends one creation, and says what to tell the seller if eBay's own list does not show the
 * location afterwards. This answer alone never counts as created.
 */
export async function createEbayLocation(
  { environment, accessToken }: EbayGrant,
  key: string,
  { name, postalCode, country }: ChannelStorageLocationShipFrom,
  write: SetupWrite = writeEbayLocation,
  signal: AbortSignal = AbortSignal.timeout(10000),
): Promise<EbaySetupError["code"]> {
  const body = JSON.stringify({
    name,
    location: { address: { postalCode, country } },
    locationTypes: ["WAREHOUSE"],
    merchantLocationStatus: "ENABLED",
  });
  try {
    const url = `${ebayHosts(environment).api}/sell/inventory/v1/location/${key}`;
    const answer = await write(url, accessToken, body, signal);
    if (answer === "refused") return "location-address";
    return answer === "forbidden" ? "location-permission" : "location-unconfirmed";
  } catch {
    return "location-unconfirmed";
  }
}
