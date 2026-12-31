export const waitlistAnalyticsEventNames = [
  "landing_page_view",
  "cta_clicked",
  "waitlist_form_started",
  "waitlist_form_submitted",
  "waitlist_signup_succeeded",
  "waitlist_signup_failed",
  "waitlist_signup_attributed",
  "waitlist_role_selected",
  "waitlist_interest_selected",
  "waitlist_marketing_consent_checked",
  "waitlist_cohort_field_saved",
  "referral_link_copied",
  "referral_share_clicked",
  "section_viewed",
  "disclosure_opened",
  "policy_link_clicked",
] as const;

export type WaitlistAnalyticsEventName = (typeof waitlistAnalyticsEventNames)[number];

/**
 * The label values the public pages send (`deployables/corten-pilot/public`). A value that is not here is counted as
 * `other`, so add a new section, call to action or experiment here in the change that starts sending it.
 */
export const waitlistAnalyticsLabels = {
  section: [
    "hero",
    "game_roster",
    "open_offers",
    "fee_comparison",
    "founders_offer",
    "final_cta",
    "faq",
    "nav",
    "mobile_sticky",
    "desktop_sticky",
    "welcome",
    "fee_calculator",
    "compare_tcgplayer",
    "compare_ebay",
  ],
  target: [
    "waitlist_form",
    "waitlist_form_final",
    "founders_terms",
    "fee_comparison_source_note",
    "faq",
    "compare_tcgplayer",
    "compare_ebay",
    "copy_share_link",
    "discord",
    "x",
    "pokemon",
    "magic-the-gathering",
    "yu-gi-oh",
    "disney-lorcana",
    "one-piece-card-game",
  ],
  field: ["email", "role", "interests", "marketingConsent"],
  role: ["buy", "sell", "both"],
  interest: ["low-sales-fees", "bulk-listing", "set-completion", "pricing-tools", "efficient-shipping"],
  variant: ["seller_first_v1", "seller_first_v2"],
  status: [],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type WaitlistAnalyticsLabel = keyof typeof waitlistAnalyticsLabels;

export type WaitlistAnalyticsProperties = Readonly<Record<string, string | number | boolean | null | undefined>>;

declare global {
  interface Window {
    dataLayer?: Array<Record<string, unknown>>;
  }
}

export function trackWaitlistEvent(name: WaitlistAnalyticsEventName, properties: WaitlistAnalyticsProperties = {}) {
  if (typeof window === "undefined") {
    return;
  }

  const detail = {
    event: name,
    ...properties,
  };

  window.dispatchEvent(new CustomEvent("chase-sets:waitlist-analytics", { detail }));
  window.dataLayer?.push(detail);
}
