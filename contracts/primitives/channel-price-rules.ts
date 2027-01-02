/**
 * Whether an eBay price may move by itself because a price on another site moved. eBay's API licence names repricing of
 * eBay listings after price changes elsewhere as something that needs eBay's written consent, so this stays false until
 * eBay has given it. Pricing, Marketplace and Channels all read it here; the native jobs pin this line.
 */
export const EBAY_PRICES_MAY_FOLLOW_OTHER_SITES: boolean = false;
