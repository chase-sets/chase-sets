/**
 * Unified support-reference lookup: an operator pastes any support-safe
 * display reference (`ORD-`, `SHP-`, `PYO-`, `SUP-`, `CSG-`, `CS-SL-`) or a raw
 * typed ULID (`ord_`, `shp_`, `pyo_`, `sup_`) and lands on the owning entity's
 * admin surface. Routing is a pure function
 * (`@chase-sets/primitives/support-reference`); resolution stays with each
 * owning context's own read model.
 *
 * Platform Operations builds the cross-context sources from owner lookup
 * functions and read pools supplied by the host. It does not import the
 * owner contexts or expose their rows in the lookup response.
 */

/** One normalized lookup result, redacted to what's safe to show a support operator (never raw account emails, payment details, etc). */
export type SupportReferenceLookupResult = Readonly<{
  contextName: string;
  entityType: string;
  displayReference: string | null;
  status: string | null;
  summary: string;
  adminHref: string | null;
}>;

/**
 * One cross-context source: a context's own display-reference lookup,
 * already bound to its own read pool. `lookupById` is omitted for sources
 * that never route from a raw typed ULID (Checkout's `CSG-`/`CS-SL-`
 * references have no raw-id form in the router).
 */
export type SupportReferenceLookupSource = Readonly<{
  contextName: string;
  lookupByReference: (reference: string) => Promise<SupportReferenceLookupResult | null>;
  lookupById?: (id: string) => Promise<SupportReferenceLookupResult | null>;
}>;

/** The composed cross-context sources supplied to Platform Operations at runtime. */
export type SupportReferenceLookupCrossContextPort = Readonly<{
  sources: readonly SupportReferenceLookupSource[];
}>;
