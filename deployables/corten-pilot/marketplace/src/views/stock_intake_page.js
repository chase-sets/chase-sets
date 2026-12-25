// @ts-check

/**
 * Enter in one card's count moves to the next card's, so a stack can be counted without leaving the
 * keyboard. Enter in the last one searches again, which keeps every count.
 * @param {KeyboardEvent} event @param {string} name
 */
export function advance(event, name) {
  const field = event.target;
  if (event.key !== "Enter" || !(field instanceof HTMLInputElement) || !field.form) return;
  /** @type {HTMLInputElement[]} */
  const counts = [];
  for (const other of Array.from(field.form.elements))
    if (other instanceof HTMLInputElement && other.name === name && other.checkVisibility()) counts.push(other);
  const next = counts[counts.indexOf(field) + 1];
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.select();
}
