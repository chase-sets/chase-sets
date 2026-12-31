const SELL_LIST_CONFIRMATION_SUPPORT_PREFIX = "CS-SL-";

function supportReferencePart(value: string) {
  return (
    value
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .slice(0, 80)
      .toUpperCase() || "UNKNOWN"
  );
}

export function sellListConfirmationSupportReference(confirmationId: string) {
  const confirmationPart = confirmationId.trim().replace(/^slc[_-]?/i, "");
  return `${SELL_LIST_CONFIRMATION_SUPPORT_PREFIX}${supportReferencePart(confirmationPart)}`;
}

/** A ULID at the end of a reference, after whatever names its kind. A ULID is written in capitals. */
const ENDS_WITH_ULID = /^(.*_)?([0-7][0-9A-HJKMNP-TV-Z]{25})$/;

/**
 * The ids a reference can stand for. It is shown in capitals, so it does not tell how its id is written: in small
 * letters throughout, or, as the seller's pages name a confirmation (`slc_chk_<ULID>`), with the ULID in capitals.
 */
export function confirmationIdsFromSellListSupportReference(supportReference: string): readonly string[] {
  const normalized = supportReference.trim();
  if (!normalized.toUpperCase().startsWith(SELL_LIST_CONFIRMATION_SUPPORT_PREFIX)) {
    return [];
  }

  const suffix = normalized.slice(SELL_LIST_CONFIRMATION_SUPPORT_PREFIX.length).trim();
  if (!suffix) {
    return [];
  }
  const normalizedSuffix = supportReferencePart(suffix);
  if (normalizedSuffix !== suffix.toUpperCase()) {
    return [];
  }

  const small = `slc_${normalizedSuffix.toLowerCase()}`;
  const withUlid = ENDS_WITH_ULID.exec(normalizedSuffix);
  return withUlid ? [small, `slc_${(withUlid[1] ?? "").toLowerCase()}${withUlid[2]}`] : [small];
}
