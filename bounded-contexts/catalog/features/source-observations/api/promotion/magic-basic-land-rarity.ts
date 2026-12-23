import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { SourceObservationNormalized } from "../../domain/domain";

const BASIC_LAND_TYPE_LINE = /^basic (snow )?land \u2014 (?:plains|island|swamp|mountain|forest)$/iu;

// Wizards lists Coldsnap's snow basics as commons. Ice Age's stay as provided: its Gatherer pages could not be read.
const SNOW_BASICS_KEEP_PROVIDER_RARITY = new Set(["ice", "csp"]);

/**
 * Magic data providers file basic lands under "common"; Wizards gives them their own rarity.
 * Returns the publisher's rarity when it differs from the provider's, otherwise null.
 */
export function magicBasicLandRarity(normalized: SourceObservationNormalized, payload: JsonValue): "land" | null {
  if (normalized.kind !== "magic-card-print" || normalized.rarity?.trim().toLowerCase() !== "common") return null;
  const match = BASIC_LAND_TYPE_LINE.exec(magicTypeLine(payload));
  if (!match) return null;
  return match[1] && SNOW_BASICS_KEEP_PROVIDER_RARITY.has(normalized.setCode.toLowerCase()) ? null : "land";
}

/** MTGJSON and Scryfall payloads wrap the card, Scrydex sends it bare; only MTGJSON calls its type line `type`. */
function magicTypeLine(payload: JsonValue): string {
  const root = asObject(payload);
  const card = asObject(root?.card) ?? root;
  const typeLine = card?.type_line ?? card?.type;
  return typeof typeLine === "string" ? typeLine.trim() : "";
}

function asObject(value: JsonValue | undefined): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}
