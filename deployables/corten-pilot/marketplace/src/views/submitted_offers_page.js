// @ts-check
// The buyer's offers (submitted_offers_page.rs). Every form works without this script, and CSS shows
// the bar once an offer is chosen. With it, the bar says how many are.
/** @import { Message } from "corten" */

/**
 * How many offers are chosen, in the bar.
 * @param {HTMLFormElement} form @param {HTMLOutputElement} count @param {Message<"count">} selected
 */
export function picked(form, count, selected) {
  const n = form.querySelectorAll('input[name="offerIds"]:checked').length;
  count.value = n === 0 ? "" : selected({ count: n });
}

/**
 * Clear reset the form: count again once it has.
 * @param {HTMLFormElement} form @param {HTMLOutputElement} count @param {Message<"count">} selected
 */
export function cleared(form, count, selected) {
  setTimeout(() => picked(form, count, selected));
}
