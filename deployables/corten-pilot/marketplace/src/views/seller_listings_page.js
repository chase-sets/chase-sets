// @ts-check
// The seller's list of listings (seller_listings_page.rs). Every form works without this script.
// With it, the bulk bar counts the checked listings, and Select all on this page checks or clears
// the boxes that are in the page when it is pressed.
/** @import { Message } from "corten" */

/**
 * How many listings are checked, in the bar and on the form (`data-picked`, which shows the bar and
 * Select all), and whether Select all is checked, part checked or clear.
 * @param {HTMLFormElement} form @param {HTMLOutputElement} count @param {HTMLInputElement} all
 * @param {Message<"count">} selected
 */
export function counted(form, count, all, selected) {
  const boxes = form.querySelectorAll('input[name="listingIds"]');
  const n = form.querySelectorAll('input[name="listingIds"]:checked').length;
  count.value = n === 0 ? "" : selected({ count: n });
  form.setAttribute("data-picked", String(n));
  all.checked = n > 0 && n === boxes.length;
  all.indeterminate = n > 0 && n < boxes.length;
}

/**
 * A box changed. When it is Select all, the listings' boxes follow it first.
 * @param {Event} event @param {HTMLFormElement} form @param {HTMLOutputElement} count
 * @param {HTMLInputElement} all @param {Message<"count">} selected
 */
export function picked(event, form, count, all, selected) {
  if (event.target === all) {
    for (const box of form.querySelectorAll('input[name="listingIds"]')) {
      if (box instanceof HTMLInputElement) box.checked = all.checked;
    }
  }
  counted(form, count, all, selected);
}

/**
 * Clear selection reset the form: count again once it has.
 * @param {HTMLFormElement} form @param {HTMLOutputElement} count @param {HTMLInputElement} all
 * @param {Message<"count">} selected
 */
export function cleared(form, count, all, selected) {
  setTimeout(() => counted(form, count, all, selected));
}
