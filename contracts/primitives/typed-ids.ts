import { decodeTime, isValid, ulid } from "ulid";

export type Ulid = string;

export type TypedUlid<Prefix extends string> = `${Prefix}_${Ulid}`;

export type InternalId<Prefix extends string> = `${Prefix}_${string}`;

export function createId<Prefix extends string>(prefix: Prefix): TypedUlid<Prefix> {
  return `${prefix}_${ulid()}` as TypedUlid<Prefix>;
}

export function createInternalId<Prefix extends string>(prefix: Prefix): InternalId<Prefix> {
  const crypto = globalThis.crypto;
  const value =
    typeof crypto?.randomUUID === "function"
      ? crypto.randomUUID()
      : createUuidFromRandomValues(crypto?.getRandomValues.bind(crypto));

  return `${prefix}_${value}` as InternalId<Prefix>;
}

function createUuidFromRandomValues(getRandomValues: Crypto["getRandomValues"] | undefined): string {
  if (!getRandomValues) {
    throw new Error("Crypto-backed internal ID generation is unavailable.");
  }

  const bytes = getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  return [...bytes]
    .map((byte, index) => {
      const value = byte.toString(16).padStart(2, "0");
      return [4, 6, 8, 10].includes(index) ? `-${value}` : value;
    })
    .join("");
}

export function parseTypedId<Prefix extends string>(value: string, prefix: Prefix): TypedUlid<Prefix> {
  if (!value.startsWith(`${prefix}_`)) {
    throw new Error(`Expected '${prefix}_' id prefix.`);
  }

  return value as TypedUlid<Prefix>;
}

/**
 * Parses a canonical typed ULID without changing the intentionally permissive
 * legacy `parseTypedId` boundary used by older contracts.
 */
export function parseStrictTypedUlid<Prefix extends string>(value: string, prefix: Prefix): TypedUlid<Prefix> {
  const expectedPrefix = `${prefix}_`;
  if (!value.startsWith(expectedPrefix)) {
    throw new Error(`Expected '${expectedPrefix}' id prefix.`);
  }

  const body = value.slice(expectedPrefix.length);
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(body) || !isValid(body)) {
    throw new Error(`Expected a canonical '${expectedPrefix}' ULID.`);
  }

  try {
    decodeTime(body);
  } catch {
    throw new Error(`Expected a canonical '${expectedPrefix}' ULID.`);
  }

  return value as TypedUlid<Prefix>;
}

export type EventId = TypedUlid<"evt">;

export type TenantId = TypedUlid<"tnt">;

export type TraceId = string;

export type SpanId = string;

export type AccountId = TypedUlid<"acc">;

export type UserId = TypedUlid<"usr">;

export type CatalogItemId = TypedUlid<"cat">;

export type InventoryItemId = TypedUlid<"inv">;

export type ListingId = TypedUlid<"lst">;

export type RepricingPolicyId = TypedUlid<"rpp">;

export type OfferId = TypedUlid<"off">;

export type OrderId = TypedUlid<"ord">;

/** Ordering-owned linkage of exactly an anchor Order and one follow-on Order (ADR 0032). */
export type OrderGroupId = TypedUlid<"ogr">;

export type ShipmentId = TypedUlid<"shp">;

/** Fulfillment-owned physical execution identity for an exact-two Order Group (ADR 0032). */
export type ShipmentGroupId = TypedUlid<"shg">;

/** Fulfillment-owned handle for one buyer-to-platform reverse shipment linked to its authorizing support context. */
export type ReturnShipmentId = TypedUlid<"rsh">;

/** Fulfillment-owned handle for a facility package that has not yet been matched to a Return Shipment. */
export type UnidentifiedReturnPackageId = TypedUlid<"urp">;

export type ReviewId = TypedUlid<"rev">;

export type SupportRequestId = TypedUlid<"sup">;

/** Identity-owned immutable account enforcement action identity. */
export type EnforcementActionId = TypedUlid<"enf">;

/** Marketplace-owned immutable listing removal identity; distinct from Identity's `enf_` account actions. */
export type ListingEnforcementActionId = TypedUlid<"lea">;

/** Platform-Operations-minted identity of one operator moderation action on reported content. */
export type ReportedContentActionId = TypedUlid<"rca">;

/** Support-owned handle for a single authorized remedy on a support request (ADR 0022). */
export type RemedyId = TypedUlid<"rmd">;

/** Settlement-owned handle for one protection-coverage reservation. Belongs to exactly one remedy (ADR 0022). */
export type CoverageId = TypedUlid<"cov">;

export type PaymentId = TypedUlid<"pay">;

export type LedgerEntryId = TypedUlid<"led">;

export type WalletAdjustmentId = TypedUlid<"wad">;

export type PayoutId = TypedUlid<"pyo">;

export type MembershipId = TypedUlid<"mbr">;

export type RoleId = TypedUlid<"rol">;

export type InvitationId = TypedUlid<"ivt">;

export type ConsentId = TypedUlid<"cns">;

export type ContactMethodId = TypedUlid<"ctm">;

export type VerificationId = TypedUlid<"vrf">;

export type CredentialId = TypedUlid<"crd">;

export type AuthenticationMethodId = TypedUlid<"atm">;

export type SessionId = TypedUlid<"ses">;

export type CheckoutSessionId = TypedUlid<"chk">;

export type ApiKeyId = TypedUlid<"key">;

export type ShippingAddressId = TypedUlid<"adr">;

/** When a typed ULID was made, in milliseconds since 1970. Null for an id that is not a canonical ULID. */
export function typedUlidTime(value: string): number | null {
  const separator = value.indexOf("_");
  try {
    return decodeTime(parseStrictTypedUlid(value, value.slice(0, separator)).slice(separator + 1));
  } catch {
    return null;
  }
}

/**
 * Reads any Listing id Marketplace can hold. Many are not ULIDs: the Create Listing page makes one from its form's
 * UUID, and the Sell List, imports, pricing and seeds build theirs from their own ids. The characters and the
 * length are those of Marketplace's recovery target, which every publication of a Listing passes.
 */
export function parseListingId(value: string): ListingId {
  if (value.length > 1024 || !/^lst_[A-Za-z0-9_:.,=|%-]+$/.test(value)) {
    throw new Error("Expected a 'lst_' id of at most 1024 letters, digits and _:.,=|%- characters.");
  }
  return value as ListingId;
}

/** Reads any User id Identity can hold. The bootstrap administrator and seeded Users have named ids, not ULIDs. */
export function parseUserId(value: string): UserId {
  if (!/^usr_[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Expected a 'usr_' id followed by 1 to 128 letters, digits, underscores and hyphens.");
  }
  return value as UserId;
}

/**
 * Reads any Account id Identity can hold. The platform administrator, the system Account and seeded Accounts have
 * named ids, and a platform administrator can name the Accounts they create. Identity refuses to create any other.
 */
export function parseAccountId(value: string): AccountId {
  if (!/^acc_[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Expected an 'acc_' id followed by 1 to 128 letters, digits, underscores and hyphens.");
  }
  return value as AccountId;
}

/**
 * Reads any Shipment id Fulfillment can hold: 26 ULID characters or a seed's name. Fulfillment derives a Shipment's
 * characters from its Order, so unlike a minted ULID they need not start with a time a ULID can hold.
 */
export function parseShipmentId(value: string): ShipmentId {
  if (!/^shp_(?:[0-9A-HJKMNP-TV-Z]{26}|seed_[a-z0-9_]{1,128})$/.test(value)) {
    throw new Error("Expected a 'shp_' id of 26 ULID characters or a seeded name.");
  }
  return value as ShipmentId;
}

/** Reads any Order id Ordering can hold: a ULID, or a seed's name. */
export function parseOrderId(value: string): OrderId {
  return /^ord_seed_[a-z0-9_]{1,128}$/.test(value) ? (value as OrderId) : parseStrictTypedUlid(value, "ord");
}

/**
 * Reads any Support Request id Platform Operations can hold: a ULID, 26 lowercase hex characters for a request opened
 * because a stock reservation was released, or a seed's name.
 */
export function parseSupportRequestId(value: string): SupportRequestId {
  return /^sup_(?:[0-9a-f]{26}|seed_[a-z0-9_]{1,128})$/.test(value)
    ? (value as SupportRequestId)
    : parseStrictTypedUlid(value, "sup");
}
