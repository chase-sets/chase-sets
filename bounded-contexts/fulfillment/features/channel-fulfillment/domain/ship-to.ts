import { createHash } from "node:crypto";
import type { ChannelFulfillmentRecordSnapshot } from "@chase-sets/event-core/public-event-payloads";
import { addressKey, normalized } from "./postage";

type ShipTo = NonNullable<ChannelFulfillmentRecordSnapshot["shipTo"]>;

/** Where a seller says an order really ships: a US address, with no phone number. */
export type CorrectedShipTo = Readonly<{
  name: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: "US";
}>;

export const shipToFields = ["name", "line1", "line2", "city", "state", "postalCode"] as const;
export type ShipToField = (typeof shipToFields)[number];

/** The longest each part may be, as a label prints it. */
const longest: Readonly<Record<ShipToField, number>> = {
  name: 80,
  line1: 80,
  line2: 80,
  city: 50,
  state: 2,
  postalCode: 10,
};

/**
 * The two letters the Postal Service uses for each state, the District of Columbia, each territory
 * and freely associated state, and each military region. A marketplace order to any of them gets its
 * label here, so a correction may name any of them and nothing else.
 */
export const usStateCodes = [
  ...["AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY"],
  ...["LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND"],
  ...["OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY"],
  "DC",
  ...["AS", "GU", "MP", "PR", "VI"],
  ...["FM", "MH", "PW"],
  ...["AA", "AE", "AP"],
] as const;
const stateCodes: ReadonlySet<string> = new Set(usStateCodes);

/** Half of a surrogate pair on its own: text that is not well-formed Unicode. */
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Text as a seller typed it, on one line: runs of spaces, tabs and line breaks become one space.
 * Null for anything that is not text, or not well-formed Unicode, which no label prints and the
 * database refuses.
 */
function line(value: unknown) {
  return typeof value === "string" && !loneSurrogate.test(value)
    ? value.normalize("NFC").replace(/\s+/gu, " ").trim()
    : null;
}

/**
 * The address a seller entered, as it is kept, or the parts that cannot be a US address a label
 * prints: a missing name, street, city, state or ZIP code, a part that is too long or is not
 * well-formed text, a state that is not one of the Postal Service's two-letter codes, or a ZIP code
 * that is not five digits or five and four.
 */
export function correctedShipTo(
  input: unknown,
): Readonly<{ shipTo: CorrectedShipTo }> | Readonly<{ invalid: readonly ShipToField[] }> {
  const sent = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const invalid: ShipToField[] = [];
  const read = (field: ShipToField, optional = false) => {
    const value = sent[field] === undefined || sent[field] === null ? "" : line(sent[field]);
    if (value === null || value.length > longest[field] || /\p{Cc}/u.test(value) || (!value && !optional)) {
      invalid.push(field);
      return "";
    }
    return value;
  };
  const name = read("name");
  const line1 = read("line1");
  const line2 = read("line2", true);
  const city = read("city");
  const state = read("state").toUpperCase();
  const postalCode = read("postalCode");
  if (!invalid.includes("state") && !stateCodes.has(state)) invalid.push("state");
  if (!invalid.includes("postalCode") && !/^\d{5}(-\d{4})?$/.test(postalCode)) invalid.push("postalCode");
  if (invalid.length) return { invalid };
  return { shipTo: { name, line1, ...(line2 ? { line2 } : {}), city, state, postalCode, country: "US" } };
}

/**
 * One value for a marketplace address, kept beside a correction to tell whether the marketplace
 * still says what the seller corrected. It is a hash, so the address itself is not kept twice.
 */
export function shipToBasis(shipTo: ShipTo) {
  return createHash("sha256")
    .update(`channel-ship-to-basis/v1\n${addressKey({ shipTo })}`)
    .digest("hex");
}

/** Whether two addresses print the same label: case, spacing and Unicode form never differ. */
export function sameShipTo(left: ShipTo | CorrectedShipTo, right: ShipTo | CorrectedShipTo) {
  return addressKey({ shipTo: left }) === addressKey({ shipTo: right });
}

/** Whether two corrections are the same address exactly as kept, part for part. */
export function identicalShipTo(left: CorrectedShipTo | null, right: CorrectedShipTo | null) {
  if (!left || !right) return left === right;
  return shipToFields.every((field) => (left[field] ?? "") === (right[field] ?? ""));
}

/** The parts of the address the seller changed, by name only. */
export function changedShipToFields(from: ShipTo, to: CorrectedShipTo): readonly ShipToField[] {
  return shipToFields.filter((field) => normalized(from[field]) !== normalized(to[field]));
}

/**
 * Whether an order's address can be corrected here. Chase Sets holds a TCGplayer order's address
 * from the seller's own read of it. A channel that keeps its buyers' addresses itself is asked for
 * them each time and none is stored here, so there is nothing here to correct: the address is
 * changed on that channel. An order whose label only its channel sells gets no label here at all.
 */
export function shipToCorrectable(record: Pick<ChannelFulfillmentRecordSnapshot, "providerKey" | "label">) {
  return record.providerKey === "tcgplayer" && record.label !== "channel";
}
